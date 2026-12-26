import crypto from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import helmet from 'helmet';
import { rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import * as defaultConfig from './config.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const LEVELS = ['INFO', 'WARN', 'ERROR', 'DEBUG'];

const upperCase = (value) => (typeof value === 'string' ? value.trim().toUpperCase() : value);
const LogLevelSchema = z.preprocess(upperCase, z.enum(LEVELS));

const LogSchema = z.strictObject({
  service: z.string().trim().min(1).max(100),
  level: LogLevelSchema,
  message: z.string().trim().min(1).max(10000),
  statusCode: z.number().int().min(100).max(599).optional(),
  // Accepts "Z" and offset timestamps; normalised to UTC ISO before queueing
  timestamp: z.iso.datetime({ offset: true }).optional(),
});

const LoginSchema = z.strictObject({
  apiKey: z.string().min(1).max(512),
});

const LogQuerySchema = z.object({
  q: z.string().trim().min(1).max(200).optional(),
  level: LogLevelSchema.optional(),
  service: z.string().trim().min(1).max(100).optional(),
  size: z.coerce.number().int().min(1).max(100).default(20),
  cursor: z.string().min(1).max(500).optional(),
});

function formatZodErrors(issues) {
  return issues.map((issue) => ({
    path: issue.path.join('.'),
    message: issue.message,
  }));
}

const sha256 = (value) => crypto.createHash('sha256').update(value).digest();

function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('timeout')), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function totalHits(result) {
  const total = result?.hits?.total;
  return typeof total === 'number' ? total : (total?.value ?? 0);
}

function isIndexMissing(error) {
  return error?.meta?.body?.error?.type === 'index_not_found_exception';
}

function parseCookies(header) {
  const cookies = {};
  if (!header) return cookies;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const name = part.slice(0, eq).trim();
    if (!name) continue;
    try {
      cookies[name] = decodeURIComponent(part.slice(eq + 1).trim());
    } catch {
      // Malformed percent-encoding: ignore this cookie instead of throwing a 500
    }
  }
  return cookies;
}

const encodeCursor = (sortValues) => Buffer.from(JSON.stringify(sortValues)).toString('base64url');

function decodeCursor(raw) {
  try {
    const value = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    if (
      Array.isArray(value) &&
      value.length === 2 &&
      typeof value[0] === 'number' &&
      Number.isFinite(value[0]) &&
      typeof value[1] === 'string' &&
      value[1].length <= 100
    ) {
      return value;
    }
  } catch {
    // fall through
  }
  return null;
}

/**
 * Builds the LogPulse Express app.
 *
 * @param {object} deps
 * @param {import('ioredis').Redis} deps.redis  Redis connection used by the API
 * @param {object} deps.es                      Elasticsearch client (ping, search)
 * @param {string} deps.writeKey                Key allowed to POST /logs
 * @param {string} deps.readKey                 Key allowed to sign in / read logs
 * @param {object} [deps.config]                Overrides for values from config.js
 * @param {string} [deps.distDir]               Directory of the built frontend
 * @param {boolean} [deps.cookieSecure]         Force the Secure flag on the session cookie
 */
export function createApp({ redis, es, writeKey, readKey, config = {}, distDir, cookieSecure }) {
  const cfg = { ...defaultConfig, ...config };
  const secureCookie =
    cookieSecure ??
    (process.env.COOKIE_SECURE
      ? process.env.COOKIE_SECURE === 'true'
      : process.env.NODE_ENV === 'production');
  const staticDir = distDir ?? path.join(__dirname, 'dist');

  const writeKeyHash = sha256(writeKey);
  const readKeyHash = sha256(readKey);

  const keysMatch = (provided, expectedHash) =>
    typeof provided === 'string' &&
    provided.length > 0 &&
    provided.length <= 512 &&
    crypto.timingSafeEqual(expectedHash, sha256(provided));

  // ---------------------------------------------------------------- sessions
  // Only a SHA-256 of the token is stored, so reading Redis never reveals a usable cookie.
  const sessionKey = (token) => `${cfg.SESSION_PREFIX}${sha256(token).toString('hex')}`;

  async function createSession() {
    const token = crypto.randomBytes(32).toString('hex');
    await redis.set(sessionKey(token), String(Date.now()), 'EX', cfg.SESSION_TTL_SECONDS);
    return token;
  }

  function readSessionToken(req) {
    const token = parseCookies(req.headers.cookie)[cfg.SESSION_COOKIE_NAME];
    return token && /^[a-f0-9]{64}$/i.test(token) ? token.toLowerCase() : null;
  }

  async function hasValidSession(req) {
    const token = readSessionToken(req);
    if (!token) return false;
    try {
      return Boolean(await redis.get(sessionKey(token)));
    } catch (error) {
      console.error('Session lookup failed:', error.message);
      return false;
    }
  }

  function cookieHeader(value, maxAge) {
    const parts = [
      `${cfg.SESSION_COOKIE_NAME}=${value}`,
      'HttpOnly',
      'SameSite=Lax',
      'Path=/',
      `Max-Age=${maxAge}`,
    ];
    if (secureCookie) parts.push('Secure');
    return parts.join('; ');
  }

  // -------------------------------------------------------------- middleware
  const limiter = (windowMs, limit, extra = {}) =>
    rateLimit({
      windowMs,
      limit,
      standardHeaders: 'draft-7',
      legacyHeaders: false,
      message: { error: 'Too many requests, please slow down' },
      ...extra,
    });

  const ingestLimiter = limiter(60 * 1000, cfg.RATE_LIMIT_INGEST_PER_MIN);
  const searchLimiter = limiter(15 * 60 * 1000, cfg.RATE_LIMIT_SEARCH_PER_15M);
  const statsLimiter = limiter(15 * 60 * 1000, cfg.RATE_LIMIT_STATS_PER_15M);
  // Only failed sign-ins count, so brute-forcing is throttled but normal use never is
  const loginLimiter = limiter(15 * 60 * 1000, cfg.RATE_LIMIT_AUTH_PER_15M, {
    skipSuccessfulRequests: true,
  });
  const lenientLimiter = limiter(15 * 60 * 1000, cfg.RATE_LIMIT_HEALTH_PER_15M);

  function requireWriteKey(req, res, next) {
    if (!keysMatch(req.get('x-api-key'), writeKeyHash)) {
      return res.status(401).json({ error: 'Unauthorized: valid write API key required' });
    }
    return next();
  }

  async function requireReadAccess(req, res, next) {
    const providedKey = req.get('x-api-key');
    if (providedKey) {
      if (keysMatch(providedKey, readKeyHash)) return next();
      return res.status(401).json({ error: 'Unauthorized: valid read API key required' });
    }
    if (await hasValidSession(req)) return next();
    return res.status(401).json({ error: 'Unauthorized: sign in or provide a read API key' });
  }

  const app = express();
  app.set('trust proxy', cfg.TRUST_PROXY);
  app.use(helmet());
  app.use(['/auth', '/logs', '/health'], (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });

  // ------------------------------------------------------------------ health
  // Liveness only: always 200 while the process is up. Point the platform's
  // health check here, so a short Elasticsearch/Redis outage doesn't restart the app.
  app.get('/healthz', (req, res) => res.status(200).json({ status: 'ok' }));

  // Readiness: reports each dependency; used by the dashboard.
  app.get('/health', lenientLimiter, async (req, res) => {
    const [elasticResult, redisResult] = await Promise.allSettled([
      withTimeout(Promise.resolve().then(() => es.ping()), 3000),
      withTimeout(Promise.resolve().then(() => redis.ping()), 3000),
    ]);
    const elastic = elasticResult.status === 'fulfilled' ? 'connected' : 'disconnected';
    const redisState = redisResult.status === 'fulfilled' ? 'connected' : 'disconnected';
    const ok = elastic === 'connected' && redisState === 'connected';
    const body = { status: ok ? 'ok' : 'error', elastic, redis: redisState };
    if (redisState === 'disconnected') body.queueError = 'Redis unavailable';
    res.status(ok ? 200 : 503).json(body);
  });

  // -------------------------------------------------------------------- auth
  app.get('/auth/session', lenientLimiter, async (req, res) => {
    if (await hasValidSession(req)) return res.status(200).json({ authenticated: true });
    return res.status(401).json({ authenticated: false });
  });

  app.post('/auth/login', loginLimiter, express.json({ limit: '2kb' }), async (req, res) => {
    const parsed = LoginSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'An API key is required' });
    }
    if (!keysMatch(parsed.data.apiKey.trim(), readKeyHash)) {
      return res.status(401).json({ error: 'Invalid read API key' });
    }
    try {
      const token = await createSession();
      res.setHeader('Set-Cookie', cookieHeader(token, cfg.SESSION_TTL_SECONDS));
      return res.status(200).json({ authenticated: true });
    } catch (error) {
      console.error('Failed to create session:', error.message);
      return res.status(503).json({ error: 'Sign-in is temporarily unavailable' });
    }
  });

  app.post('/auth/logout', lenientLimiter, async (req, res) => {
    const token = readSessionToken(req);
    if (token) {
      try {
        await redis.del(sessionKey(token));
      } catch (error) {
        console.error('Failed to delete session:', error.message);
      }
    }
    res.setHeader('Set-Cookie', cookieHeader('', 0));
    return res.status(200).json({ authenticated: false });
  });

  // --------------------------------------------------------------- ingestion
  function buildEntry(data) {
    const id = crypto.randomUUID();
    const doc = {
      id,
      service: data.service,
      level: data.level,
      message: data.message,
      timestamp: data.timestamp ? new Date(data.timestamp).toISOString() : new Date().toISOString(),
    };
    if (data.statusCode !== undefined) doc.statusCode = data.statusCode;
    return { id, payload: JSON.stringify(doc) };
  }

  async function queueHasRoom(count) {
    const length = await redis.xlen(cfg.STREAM_KEY);
    return length + count <= cfg.MAX_QUEUE_LENGTH;
  }

  function rejectQueueFull(res) {
    res.set('Retry-After', '5');
    return res.status(503).json({ error: 'Ingestion queue is full, retry shortly' });
  }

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
        if (!(await queueHasRoom(1))) return rejectQueueFull(res);
        const entry = buildEntry(parsed.data);
        await redis.xadd(cfg.STREAM_KEY, '*', 'id', entry.id, 'payload', entry.payload);
        return res.status(202).json({ status: 'queued', id: entry.id });
      } catch (error) {
        console.error('Failed to queue log:', error.message);
        return res.status(503).json({ error: 'Log queue unavailable, retry shortly' });
      }
    }
  );

  const BatchSchema = z.strictObject({
    logs: z.array(LogSchema).min(1).max(cfg.BATCH_INGEST_MAX),
  });

  app.post(
    '/logs/batch',
    ingestLimiter,
    requireWriteKey,
    express.json({ limit: '1mb' }),
    async (req, res) => {
      const parsed = BatchSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ errors: formatZodErrors(parsed.error.issues) });
      }
      try {
        const count = parsed.data.logs.length;
        if (!(await queueHasRoom(count))) return rejectQueueFull(res);
        const pipeline = redis.pipeline();
        for (const log of parsed.data.logs) {
          const entry = buildEntry(log);
          pipeline.xadd(cfg.STREAM_KEY, '*', 'id', entry.id, 'payload', entry.payload);
        }
        const results = await pipeline.exec();
        const failed = results.find(([error]) => error);
        if (failed) throw failed[0];
        return res.status(202).json({ status: 'queued', count });
      } catch (error) {
        console.error('Failed to queue log batch:', error.message);
        return res.status(503).json({ error: 'Log queue unavailable, retry shortly' });
      }
    }
  );

  // ------------------------------------------------------------------- stats
  const emptyEsStats = () => ({
    total: 0,
    byLevel: Object.fromEntries(LEVELS.map((level) => [level, 0])),
    services: [],
    totalServices: 0,
    servicesTruncated: false,
    activeServiceCount: 0,
    timeline: [],
  });

    async function loadEsStats() {
    let result;
    try {
      result = await es.search({
        index: cfg.LOGS_INDEX,
        size: 0,
        track_total_hits: true,
        aggs: {
          by_level: { terms: { field: 'level', size: 10 } },
          services: {
            terms: { field: 'service', size: cfg.SERVICES_LIMIT },
            // per-service values the "Source details" table needs
            aggs: {
              errors: { filter: { term: { level: 'ERROR' } } },
              latest: { max: { field: '@timestamp' } },
            },
          },
          service_count: { cardinality: { field: 'service' } },
          active: {
            filter: {
              range: { '@timestamp': { gte: `now-${cfg.ACTIVE_SERVICES_WINDOW}` } },
            },
            aggs: { services: { cardinality: { field: 'service' } } },
          },
          timeline: {
            auto_date_histogram: { field: '@timestamp', buckets: cfg.TIMELINE_BUCKETS },
          },
        },
      });
    } catch (error) {
      if (isIndexMissing(error)) return emptyEsStats();
      throw error;
    }

    const aggs = result.aggregations ?? {};
    const stats = emptyEsStats();
    stats.total = totalHits(result);

    for (const bucket of aggs.by_level?.buckets ?? []) {
      stats.byLevel[bucket.key] = bucket.doc_count;
    }

    stats.services = (aggs.services?.buckets ?? []).map((bucket) => ({
      name: bucket.key,
      count: bucket.doc_count,
      errors: bucket.errors?.doc_count ?? 0,
      latestTimestamp: bucket.latest?.value_as_string ?? null,
    }));
    stats.totalServices = Math.max(aggs.service_count?.value ?? 0, stats.services.length);
    stats.servicesTruncated = (aggs.services?.sum_other_doc_count ?? 0) > 0;
    stats.activeServiceCount = aggs.active?.services?.value ?? 0;

    stats.timeline = (aggs.timeline?.buckets ?? []).map((bucket) => ({
      timestamp: bucket.key_as_string ?? new Date(bucket.key).toISOString(),
      count: bucket.doc_count,
    }));
       return stats;
  } // end of loadEsStats

  // Short cache + request coalescing: many dashboards polling never multiply ES aggregations
  const statsCache = { at: 0, value: null, inflight: null };

  function getEsStats() {
    if (statsCache.value && Date.now() - statsCache.at < cfg.STATS_CACHE_TTL_MS) {
      return Promise.resolve(statsCache.value);
    }
    if (!statsCache.inflight) {
      statsCache.inflight = loadEsStats()
        .then((value) => {
          statsCache.value = value;
          statsCache.at = Date.now();
          return value;
        })
        .finally(() => {
          statsCache.inflight = null;
        });
    }
    return statsCache.inflight;
  }

  async function getQueueInfo() {
    try {
      const [queueDepth, dlqDepth] = await Promise.all([
        redis.xlen(cfg.STREAM_KEY),
        redis.xlen(cfg.DLQ_STREAM_KEY),
      ]);
      return { queueDepth, dlqDepth, queueError: null };
    } catch (error) {
      console.error('Queue depth lookup failed:', error.message);
      return { queueDepth: null, dlqDepth: null, queueError: 'Redis unavailable' };
    }
  }

  app.get('/logs/stats', statsLimiter, requireReadAccess, async (req, res) => {
    try {
      const [esStats, queueInfo] = await Promise.all([getEsStats(), getQueueInfo()]);
      return res.status(200).json({
        ...esStats,
        ...queueInfo,
        maxQueueLength: cfg.MAX_QUEUE_LENGTH,
        activeWindow: cfg.ACTIVE_SERVICES_WINDOW,
        generatedAt: new Date().toISOString(),
      });
    } catch (error) {
      console.error('Failed to query log stats:', error.message);
      return res.status(503).json({ error: 'Search backend unavailable' });
    }
  });

  // ------------------------------------------------------------------ search
  function toLog(source) {
    const log = {
      id: source.id,
      timestamp: source.timestamp ?? source['@timestamp'],
      service: source.service,
      level: source.level,
      message: source.message,
    };
    if (source.statusCode !== undefined) log.statusCode = source.statusCode;
    return log;
  }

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
        return res.status(400).json({ errors: [{ path: 'cursor', message: 'Invalid cursor' }] });
      }
    }

    const must = [];
    const filter = [];
    if (q !== undefined) must.push({ match: { message: { query: q, operator: 'and' } } });
    if (level !== undefined) filter.push({ term: { level } });
    if (service !== undefined) filter.push({ term: { service } });

    try {
      const result = await es.search({
        index: cfg.LOGS_INDEX,
        // One extra hit tells us whether another page exists without a second query
        size: size + 1,
        track_total_hits: true,
        // `id` breaks ties between identical timestamps so search_after never skips or repeats rows
        sort: [{ '@timestamp': 'desc' }, { id: 'asc' }],
        query: { bool: { must, filter } },
        ...(searchAfter ? { search_after: searchAfter } : {}),
      });

      const hits = result.hits?.hits ?? [];
      const hasMore = hits.length > size;
      const page = hasMore ? hits.slice(0, size) : hits;
      const nextCursor = hasMore ? encodeCursor(page[page.length - 1].sort) : null;

      return res.status(200).json({
        total: totalHits(result),
        logs: page.map((hit) => toLog(hit._source)),
        hasMore,
        nextCursor,
      });
    } catch (error) {
      if (isIndexMissing(error)) {
        return res.status(200).json({ total: 0, logs: [], hasMore: false, nextCursor: null });
      }
      console.error('Failed to query logs:', error.message);
      return res.status(503).json({ error: 'Search backend unavailable' });
    }
  });

  // ---------------------------------------------------------------- frontend
  app.use(
    '/assets',
    express.static(path.join(staticDir, 'assets'), { maxAge: '1y', immutable: true })
  );
  app.use(express.static(staticDir, { index: false, maxAge: '1h' }));

  app.get('/{*splat}', (req, res) => {
    if (
      req.path.startsWith('/logs') ||
      req.path.startsWith('/api') ||
      req.path.startsWith('/auth')
    ) {
      return res.status(404).json({ error: 'API route not found' });
    }
    const indexFile = path.join(staticDir, 'index.html');
    if (!existsSync(indexFile)) {
      return res.status(404).json({ error: 'Frontend not built. Run "npm run build".' });
    }
    res.set('Cache-Control', 'no-cache');
    return res.sendFile(indexFile);
  });

  // ------------------------------------------------------------------ errors
  // eslint-disable-next-line no-unused-vars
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

  return app;
}
