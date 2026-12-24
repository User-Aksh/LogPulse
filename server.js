import 'dotenv/config';
import crypto from 'node:crypto';
import express from 'express';
import helmet from 'helmet';
import { rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';
import Redis from 'ioredis';
import { client, ensureIndexSetup, testConnection } from './elasticClient.js';
import {
  ACTIVE_SERVICES_WINDOW,
  DLQ_STREAM_KEY,
  EMBEDDED_WORKER,
  LOGS_INDEX,
  MAX_QUEUE_LENGTH,
  PORT,
  SESSION_COOKIE_NAME,
  SESSION_TTL_SECONDS,
  STATS_CACHE_TTL_MS,
  STREAM_KEY,
} from './config.js';
import { startWorker } from './worker.js';

const redis = new Redis(process.env.REDIS_URL);
redis.on('error', (error) => {
  console.error('Redis error:', error.message);
});

const LOGPULSE_WRITE_KEY = process.env.LOGPULSE_WRITE_KEY;
const LOGPULSE_READ_KEY = process.env.LOGPULSE_READ_KEY;
const COOKIE_SECURE =
  process.env.COOKIE_SECURE === 'true' || process.env.NODE_ENV === 'production';

if (!LOGPULSE_WRITE_KEY || !LOGPULSE_READ_KEY) {
  console.error(
    'LOGPULSE_WRITE_KEY and LOGPULSE_READ_KEY environment variables are required'
  );
  process.exit(1);
}

const sha256 = (value) => crypto.createHash('sha256').update(value).digest();
const expectedWriteKeyHash = sha256(LOGPULSE_WRITE_KEY);
const expectedReadKeyHash = sha256(LOGPULSE_READ_KEY);

function keysMatch(providedKey, expectedHash) {
  if (typeof providedKey !== 'string' || !providedKey) return false;
  const providedHash = sha256(providedKey);
  return crypto.timingSafeEqual(expectedHash, providedHash);
}

const SESSION_PREFIX = 'logpulse:session:';

function parseCookies(cookieHeader) {
  const cookies = {};
  if (!cookieHeader) return cookies;
  for (const part of cookieHeader.split(';')) {
    const eqIndex = part.indexOf('=');
    if (eqIndex === -1) continue;
    const key = part.slice(0, eqIndex).trim();
    const value = part.slice(eqIndex + 1).trim();
    if (key) cookies[key] = decodeURIComponent(value);
  }
  return cookies;
}

function setSessionCookie(res, token) {
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'HttpOnly',
    'SameSite=Lax',
    'Path=/',
    `Max-Age=${SESSION_TTL_SECONDS}`,
  ];
  if (COOKIE_SECURE) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

function clearSessionCookie(res) {
  const parts = [
    `${SESSION_COOKIE_NAME}=`,
    'HttpOnly',
    'SameSite=Lax',
    'Path=/',
    'Max-Age=0',
  ];
  if (COOKIE_SECURE) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

async function hasValidSession(req) {
  const cookies = parseCookies(req.headers.cookie);
  const token = cookies[SESSION_COOKIE_NAME];
  if (!token || !/^[a-f0-9]{64}$/i.test(token)) return false;
  try {
    const value = await redis.get(`${SESSION_PREFIX}${token}`);
    return Boolean(value);
  } catch (error) {
    console.error('Session lookup failed:', error.message);
    return false;
  }
}

function requireWriteKey(req, res, next) {
  const providedKey = req.get('x-api-key');
  if (!keysMatch(providedKey, expectedWriteKeyHash)) {
    return res.status(401).json({ error: 'Unauthorized: valid write API key required' });
  }
  return next();
}

async function requireReadAccess(req, res, next) {
  const providedKey = req.get('x-api-key');
  if (providedKey) {
    if (keysMatch(providedKey, expectedReadKeyHash)) {
      return next();
    }
    return res.status(401).json({ error: 'Unauthorized: valid read API key required' });
  }

  if (await hasValidSession(req)) {
    return next();
  }

  return res.status(401).json({ error: 'Unauthorized: sign in or provide a read API key' });
}

const LogLevelSchema = z.enum(['INFO', 'WARN', 'ERROR', 'DEBUG']);

const LogSchema = z
  .object({
    id: z.string().trim().min(1).max(128).optional(),
    service: z.string().trim().min(1).max(100),
    level: LogLevelSchema,
    message: z.string().trim().min(1).max(10000),
    statusCode: z.number().int().min(100).max(599).optional(),
    timestamp: z.string().datetime().default(() => new Date().toISOString()),
  })
  .strict();

const MAX_BATCH_SIZE = 500;
const BatchLogObjectSchema = z.object({
  logs: z.array(LogSchema).min(1).max(MAX_BATCH_SIZE),
});
const BatchLogArraySchema = z.array(LogSchema).min(1).max(MAX_BATCH_SIZE);

const LogQuerySchema = z.object({
  q: z.string().trim().min(1).max(200).optional(),
  level: LogLevelSchema.optional(),
  service: z.string().trim().min(1).max(100).optional(),
  size: z.coerce.number().int().min(1).max(100).default(20),
  cursor: z.string().trim().min(1).max(512).optional(),
});

const ACTIVE_WINDOW_OPTIONS = new Set(['1h', '6h', '24h', '7d', '30d']);
const StatsQuerySchema = z.object({
  activeWindow: z
    .string()
    .trim()
    .refine((value) => ACTIVE_WINDOW_OPTIONS.has(value), {
      message: 'activeWindow must be one of 1h, 6h, 24h, 7d, 30d',
    })
    .default(ACTIVE_WINDOW_OPTIONS.has(ACTIVE_SERVICES_WINDOW) ? ACTIVE_SERVICES_WINDOW : '24h'),
});

function formatZodErrors(issues) {
  return issues.map((issue) => ({
    path: issue.path.join('.'),
    message: issue.message,
  }));
}

function encodeCursor(sortValues) {
  return Buffer.from(JSON.stringify(sortValues), 'utf8').toString('base64url');
}

function decodeCursor(cursor) {
  try {
    const raw = Buffer.from(cursor, 'base64url').toString('utf8');
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.length !== 2) return null;
    if (typeof parsed[0] !== 'number' && typeof parsed[0] !== 'string') return null;
    if (typeof parsed[1] !== 'string') return null;
    return parsed;
  } catch {
    return null;
  }
}

function normalizeLogForQueue(entry) {
  const id = entry.id || crypto.randomUUID();
  const timestamp = entry.timestamp || new Date().toISOString();
  return {
    id,
    service: entry.service,
    level: entry.level,
    message: entry.message,
    ...(entry.statusCode !== undefined ? { statusCode: entry.statusCode } : {}),
    timestamp,
    '@timestamp': timestamp,
  };
}

async function getQueueStatus() {
  try {
    const [queueDepth, dlqDepth] = await Promise.all([
      redis.xlen(STREAM_KEY),
      redis.xlen(DLQ_STREAM_KEY),
    ]);
    return { queueDepth, dlqDepth, queueError: null };
  } catch (error) {
    return {
      queueDepth: null,
      dlqDepth: null,
      queueError: error?.message || 'Unable to reach Redis',
    };
  }
}

async function enqueueLogs(entries) {
  const currentLength = await redis.xlen(STREAM_KEY);
  if (currentLength + entries.length > MAX_QUEUE_LENGTH) {
    return {
      ok: false,
      status: 503,
      body: {
        error: 'Ingestion queue is full',
        queueDepth: currentLength,
        maxQueueLength: MAX_QUEUE_LENGTH,
      },
    };
  }

  const normalized = entries.map(normalizeLogForQueue);
  const pipeline = redis.pipeline();
  for (const doc of normalized) {
    pipeline.xadd(STREAM_KEY, '*', 'id', doc.id, 'payload', JSON.stringify(doc));
  }
  const results = await pipeline.exec();
  const failed = results?.find(([err]) => err);
  if (failed) {
    throw failed[0];
  }

  return {
    ok: true,
    ids: normalized.map((doc) => doc.id),
  };
}

function positiveEnvInt(name, fallback) {
  const parsed = Number.parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

const SERVICE_BUCKET_LIMIT = positiveEnvInt('SERVICE_BUCKET_LIMIT', 500);

const ingestLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: positiveEnvInt('RATE_LIMIT_INGEST_PER_MIN', 6000),
  standardHeaders: true,
  legacyHeaders: false,
});

const searchLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: positiveEnvInt('RATE_LIMIT_SEARCH_PER_15M', 1000),
  standardHeaders: true,
  legacyHeaders: false,
});

const statsLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: positiveEnvInt('RATE_LIMIT_STATS_PER_15M', 600),
  standardHeaders: true,
  legacyHeaders: false,
});

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: positiveEnvInt('RATE_LIMIT_AUTH_PER_15M', 30),
  standardHeaders: true,
  legacyHeaders: false,
});

const statsCache = new Map();

const app = express();
const distDir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'dist');

app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        ...helmet.contentSecurityPolicy.getDefaultDirectives(),
        'style-src': ["'self'", 'https://fonts.googleapis.com'],
        'font-src': ["'self'", 'https://fonts.gstatic.com'],
      },
    },
  })
);

app.use(express.static(distDir));
app.get('/', (req, res, next) => {
  if (existsSync(path.join(distDir, 'index.html'))) {
    return res.sendFile(path.join(distDir, 'index.html'));
  }
  return next();
});

app.get('/health', async (req, res) => {
  const [esOk, redisOk, queue] = await Promise.all([
    client
      .ping()
      .then(() => true)
      .catch(() => false),
    redis
      .ping()
      .then((reply) => reply === 'PONG')
      .catch(() => false),
    getQueueStatus(),
  ]);

  const healthy = esOk && redisOk && queue.queueError === null;
  const payload = {
    status: healthy ? 'ok' : 'error',
    elastic: esOk ? 'connected' : 'disconnected',
    redis: redisOk ? 'connected' : 'disconnected',
    queueDepth: queue.queueDepth,
    dlqDepth: queue.dlqDepth,
    maxQueueLength: MAX_QUEUE_LENGTH,
    ...(queue.queueError ? { queueError: queue.queueError } : {}),
  };

  return res.status(healthy ? 200 : 503).json(payload);
});

// Dashboard session endpoints (read-only access, HttpOnly cookie)
app.post('/auth/login', authLimiter, express.json({ limit: '4kb' }), async (req, res) => {
  const providedKey = req.body?.apiKey;
  if (!keysMatch(providedKey, expectedReadKeyHash)) {
    return res.status(401).json({ error: 'Invalid read API key' });
  }

  try {
    const token = crypto.randomBytes(32).toString('hex');
    await redis.set(
      `${SESSION_PREFIX}${token}`,
      JSON.stringify({ role: 'reader', createdAt: new Date().toISOString() }),
      'EX',
      SESSION_TTL_SECONDS
    );
    setSessionCookie(res, token);
    return res.status(200).json({
      authenticated: true,
      role: 'reader',
      expiresIn: SESSION_TTL_SECONDS,
    });
  } catch (error) {
    console.error('Failed to create session:', error);
    return res.status(500).json({ error: 'Unable to create session' });
  }
});

app.post('/auth/logout', async (req, res) => {
  const cookies = parseCookies(req.headers.cookie);
  const token = cookies[SESSION_COOKIE_NAME];
  if (token) {
    await redis.del(`${SESSION_PREFIX}${token}`).catch(() => {});
  }
  clearSessionCookie(res);
  return res.status(200).json({ authenticated: false });
});

app.get('/auth/session', async (req, res) => {
  const valid = await hasValidSession(req);
  if (!valid) {
    return res.status(401).json({ authenticated: false });
  }
  return res.status(200).json({ authenticated: true, role: 'reader' });
});

// Ingestion endpoints (write API key only, dedicated high-throughput rate limit)
app.post(
  '/logs',
  ingestLimiter,
  requireWriteKey,
  express.json({ limit: '16kb' }),
  async (req, res) => {
    const parsed = LogSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ errors: formatZodErrors(parsed.error.issues) });
    }

    try {
      const result = await enqueueLogs([parsed.data]);
      if (!result.ok) {
        res.setHeader('Retry-After', '5');
        return res.status(result.status).json(result.body);
      }
      return res.status(202).json({ status: 'queued', id: result.ids[0] });
    } catch (error) {
      console.error('Failed to enqueue log:', error);
      return res.status(503).json({ error: 'Queue unavailable' });
    }
  }
);

app.post(
  '/logs/batch',
  ingestLimiter,
  requireWriteKey,
  express.json({ limit: '1mb' }),
  async (req, res) => {
    const parsed = Array.isArray(req.body)
      ? BatchLogArraySchema.safeParse(req.body)
      : BatchLogObjectSchema.safeParse(req.body);

    if (!parsed.success) {
      return res.status(400).json({ errors: formatZodErrors(parsed.error.issues) });
    }

    const entries = Array.isArray(parsed.data) ? parsed.data : parsed.data.logs;

    try {
      const result = await enqueueLogs(entries);
      if (!result.ok) {
        res.setHeader('Retry-After', '5');
        return res.status(result.status).json(result.body);
      }
      return res.status(202).json({
        status: 'queued',
        count: result.ids.length,
        ids: result.ids,
      });
    } catch (error) {
      console.error('Failed to enqueue log batch:', error);
      return res.status(503).json({ error: 'Queue unavailable' });
    }
  }
);

// Stats endpoint (read API key or dashboard session, cached, dedicated rate limit)
app.get('/logs/stats', statsLimiter, requireReadAccess, async (req, res) => {
  const parsed = StatsQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    return res.status(400).json({ errors: formatZodErrors(parsed.error.issues) });
  }

  const { activeWindow } = parsed.data;
  const cached = statsCache.get(activeWindow);
  if (cached && Date.now() - cached.timestamp < STATS_CACHE_TTL_MS) {
    res.setHeader('X-Cache', 'HIT');
    return res.status(200).json({ ...cached.data, cached: true });
  }

  try {
    const [esResult, queue] = await Promise.all([
      client.search({
        index: LOGS_INDEX,
        size: 0,
        track_total_hits: true,
        aggs: {
          by_level: {
            terms: { field: 'level', size: 10 },
          },
          total_services: {
            cardinality: { field: 'service' },
          },
          active_services: {
            filter: {
              range: {
                '@timestamp': { gte: `now-${activeWindow}` },
              },
            },
            aggs: {
              count: { cardinality: { field: 'service' } },
            },
          },
          by_service: {
            terms: { field: 'service', size: SERVICE_BUCKET_LIMIT },
            aggs: {
              errors: { filter: { term: { level: 'ERROR' } } },
              latest: { max: { field: 'timestamp' } },
            },
          },
          timeline: {
            auto_date_histogram: {
              field: 'timestamp',
              buckets: 24,
            },
          },
        },
      }),
      getQueueStatus(),
    ]);

    const total =
      typeof esResult.hits.total === 'number'
        ? esResult.hits.total
        : (esResult.hits.total?.value ?? 0);

    const byLevel = { INFO: 0, WARN: 0, ERROR: 0, DEBUG: 0 };
    for (const bucket of esResult.aggregations?.by_level?.buckets ?? []) {
      if (bucket.key in byLevel) byLevel[bucket.key] = bucket.doc_count;
    }

    const services = (esResult.aggregations?.by_service?.buckets ?? []).map((bucket) => ({
      name: bucket.key,
      count: bucket.doc_count,
      errors: bucket.errors?.doc_count ?? 0,
      latestTimestamp: bucket.latest?.value_as_string ?? null,
    }));

    const totalServices = esResult.aggregations?.total_services?.value ?? services.length;
    const activeServiceCount = esResult.aggregations?.active_services?.count?.value ?? 0;
    const servicesTruncated =
      (esResult.aggregations?.by_service?.sum_other_doc_count ?? 0) > 0;

    const timeline = (esResult.aggregations?.timeline?.buckets ?? []).map((bucket) => ({
      timestamp: bucket.key_as_string,
      count: bucket.doc_count,
    }));

    const payload = {
      total,
      queueDepth: queue.queueDepth,
      dlqDepth: queue.dlqDepth,
      maxQueueLength: MAX_QUEUE_LENGTH,
      queueError: queue.queueError,
      byLevel,
      services,
      activeWindow,
      activeServiceCount,
      totalServices,
      servicesTruncated,
      timeline,
      generatedAt: new Date().toISOString(),
    };

    statsCache.set(activeWindow, { timestamp: Date.now(), data: payload });
    res.setHeader('X-Cache', 'MISS');
    return res.status(200).json({ ...payload, cached: false });
  } catch (error) {
    const errorType = error?.meta?.body?.error?.type;
    if (errorType === 'index_not_found_exception') {
      const queue = await getQueueStatus();
      return res.status(200).json({
        total: 0,
        queueDepth: queue.queueDepth,
        dlqDepth: queue.dlqDepth,
        maxQueueLength: MAX_QUEUE_LENGTH,
        queueError: queue.queueError,
        byLevel: { INFO: 0, WARN: 0, ERROR: 0, DEBUG: 0 },
        services: [],
        activeWindow,
        activeServiceCount: 0,
        totalServices: 0,
        servicesTruncated: false,
        timeline: [],
        generatedAt: new Date().toISOString(),
        cached: false,
      });
    }
    console.error('Failed to query log stats:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// Search endpoint (read API key or dashboard session, search_after pagination, dedicated rate limit)
app.get('/logs', searchLimiter, requireReadAccess, async (req, res) => {
  const parsed = LogQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    return res.status(400).json({ errors: formatZodErrors(parsed.error.issues) });
  }

  const { q, level, service, size, cursor } = parsed.data;

  let searchAfter;
  if (cursor !== undefined) {
    searchAfter = decodeCursor(cursor);
    if (!searchAfter) {
      return res.status(400).json({
        errors: [{ path: 'cursor', message: 'Invalid pagination cursor' }],
      });
    }
  }

  const must = [];
  const filter = [];

  if (q !== undefined) {
    must.push({ match: { message: q } });
  }
  if (level !== undefined) {
    filter.push({ term: { level } });
  }
  if (service !== undefined) {
    filter.push({ term: { service } });
  }

  try {
    const searchParams = {
      index: LOGS_INDEX,
      size,
      track_total_hits: true,
      sort: [{ timestamp: 'desc' }, { id: 'asc' }],
      query: {
        bool: {
          must,
          filter,
        },
      },
    };

    if (searchAfter) {
      searchParams.search_after = searchAfter;
    }

    const result = await client.search(searchParams);

    const total =
      typeof result.hits.total === 'number'
        ? result.hits.total
        : (result.hits.total?.value ?? 0);
    const hits = result.hits.hits ?? [];
    const logs = hits.map((hit) => hit._source);
    const lastHit = hits[hits.length - 1];
    const nextCursor =
      hits.length === size && Array.isArray(lastHit?.sort) && lastHit.sort.length === 2
        ? encodeCursor(lastHit.sort)
        : null;

    return res.status(200).json({
      total,
      logs,
      nextCursor,
      hasMore: nextCursor !== null,
    });
  } catch (error) {
    const errorType = error?.meta?.body?.error?.type;
    if (errorType === 'index_not_found_exception') {
      return res.status(200).json({ total: 0, logs: [], nextCursor: null, hasMore: false });
    }
    console.error('Failed to query logs:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

app.use((err, req, res, next) => {
  if (err?.type === 'entity.parse.failed') {
    return res.status(400).json({ errors: [{ path: '', message: 'Invalid JSON body' }] });
  }
  if (err?.type === 'entity.too.large') {
    return res.status(413).json({ errors: [{ path: '', message: 'Payload too large' }] });
  }
  console.error('Unhandled error:', err);
  return res.status(500).json({ error: 'Internal server error' });
});

try {
  await testConnection();
  await ensureIndexSetup();
} catch (error) {
  console.error('Failed to initialize Elasticsearch:', error);
  process.exit(1);
}

const server = app.listen(PORT, () => {
  console.log(`Server listening on port ${PORT}`);
});

let workerHandle = null;

if (EMBEDDED_WORKER) {
  console.log('EMBEDDED_WORKER=true — starting background worker inside server process');
  startWorker({ skipInit: true })
    .then((handle) => {
      workerHandle = handle;
    })
    .catch((error) => {
      console.error('Embedded worker failed to start:', error);
    });
}

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Received ${signal}, shutting down...`);
  if (workerHandle) {
    workerHandle.stop();
  }
  await new Promise((resolve) => server.close(resolve));
  if (workerHandle) {
    await workerHandle.done;
  }
  await redis.quit().catch(() => {});
  process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
