import 'dotenv/config';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import helmet from 'helmet';
import { rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import { client, testConnection } from './elasticClient.js';
import Redis from 'ioredis';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = process.env.PORT || 3000;
const LOGS_INDEX = 'app-logs';
const QUEUE_KEY = 'logpulse:queue';
const SESSION_PREFIX = 'logpulse:session:';
const SESSION_COOKIE_NAME = 'logpulse_session';
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 7; // 7 days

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
    service: z.string().trim().min(1).max(100),
    level: LogLevelSchema,
    message: z.string().trim().min(1).max(10000),
    statusCode: z.number().int().min(100).max(599).optional(),
    timestamp: z.string().datetime().default(() => new Date().toISOString()),
  })
  .strict();

const LogQuerySchema = z.object({
  q: z.string().trim().min(1).max(200).optional(),
  level: LogLevelSchema.optional(),
  service: z.string().trim().min(1).max(100).optional(),
  size: z.coerce.number().int().min(1).max(100).default(20),
  from: z.coerce.number().int().min(0).max(10000).default(0),
});

function formatZodErrors(issues) {
  return issues.map((issue) => ({
    path: issue.path.join('.'),
    message: issue.message,
  }));
}

const app = express();
app.set('trust proxy', 1);

app.use(helmet());
app.use(
  rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 100,
    standardHeaders: true,
    legacyHeaders: false,
  })
);

app.get('/health', async (req, res) => {
  try {
    await client.ping();
    res.status(200).json({ status: 'ok', elastic: 'connected' });
  } catch {
    res.status(503).json({ status: 'error', elastic: 'disconnected' });
  }
});

app.post('/logs', requireWriteKey, express.json({ limit: '10kb' }), async (req, res) => {
  const parsed = LogSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ errors: formatZodErrors(parsed.error.issues) });
  }

  try {
    await redis.rpush(QUEUE_KEY, JSON.stringify(parsed.data));
    return res.status(202).json({ status: 'queued' });
  } catch (error) {
    console.error('Failed to queue log:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

app.get('/logs/stats', requireReadAccess, async (req, res) => {
  try {
    const result = await client.search({
      index: LOGS_INDEX,
      size: 0,
      aggs: {
        error_count: {
          filter: { term: { level: 'ERROR' } },
        },
        services: {
          terms: { field: 'service', size: 100 },
        },
      },
    });

    const total =
      typeof result.hits.total === 'number'
        ? result.hits.total
        : (result.hits.total?.value ?? 0);
    const errors = result.aggregations?.error_count?.doc_count ?? 0;
    const services = (result.aggregations?.services?.buckets ?? []).map(
      (b) => b.key
    );

    return res.status(200).json({
      total,
      errors,
      activeServices: services.length,
      services,
    });
  } catch (error) {
    const errorType = error?.meta?.body?.error?.type;
    if (errorType === 'index_not_found_exception') {
      return res.status(200).json({
        total: 0,
        errors: 0,
        activeServices: 0,
        services: [],
      });
    }
    console.error('Failed to query log stats:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

app.get('/logs', requireReadAccess, async (req, res) => {
  const parsed = LogQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    return res.status(400).json({ errors: formatZodErrors(parsed.error.issues) });
  }

  const { q, level, service, size, from } = parsed.data;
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
    const result = await client.search({
      index: LOGS_INDEX,
      from,
      size,
      sort: [{ timestamp: 'desc' }],
      query: {
        bool: {
          must,
          filter,
        },
      },
    });

    const total =
      typeof result.hits.total === 'number'
        ? result.hits.total
        : (result.hits.total?.value ?? 0);
    const logs = result.hits.hits.map((hit) => hit._source);

    return res.status(200).json({ total, logs });
  } catch (error) {
    const errorType = error?.meta?.body?.error?.type;
    if (errorType === 'index_not_found_exception') {
      return res.status(200).json({ total: 0, logs: [] });
    }
    console.error('Failed to query logs:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// Serve the built Vite frontend (dist/)
const distPath = path.join(__dirname, 'dist');
app.use(express.static(distPath));
app.get('/{*splat}', (req, res) => {
  if (req.path.startsWith('/logs') || req.path.startsWith('/api') || req.path.startsWith('/auth')) {
    return res.status(404).json({ error: 'API route not found' });
  }
  return res.sendFile(path.join(distPath, 'index.html'));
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

async function startQueueWorker() {
  const workerRedis = new Redis(process.env.REDIS_URL);
  console.log(`Worker listening on Redis queue "${QUEUE_KEY}"`);

  while (true) {
    try {
      const result = await workerRedis.blpop(QUEUE_KEY, 0);
      if (!result) continue;

      const [, rawLog] = result;
      const log = JSON.parse(rawLog);

      await client.index({
        index: LOGS_INDEX,
        document: {
          ...log,
          '@timestamp': log.timestamp,
        },
      });

      console.log(`Indexed log: [${log.level}] ${log.service} - ${log.message}`);
    } catch (error) {
      console.error('Worker failed to process log:', error);
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
}

try {
  await testConnection();
} catch (error) {
  console.error('Failed to connect to Elasticsearch:', error);
  process.exit(1);
}

app.listen(PORT, () => {
  console.log(`Server listening on port ${PORT}`);
  startQueueWorker();
});