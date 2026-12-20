import 'dotenv/config';
import crypto from 'node:crypto';
import express from 'express';
import helmet from 'helmet';
import {rateLimit} from 'express-rate-limit';
import { z } from 'zod';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';
import { client, testConnection } from './elasticClient.js';
import Redis from 'ioredis'


const redis = new Redis(process.env.REDIS_URL);
redis.on('error', (error) => {
  console.error('Redis error:', error.message);
});
const PORT = process.env.PORT || 3000;
const LOGS_INDEX = 'app-logs';
const LOGPULSE_API_KEY = process.env.LOGPULSE_API_KEY;
const QUEUE_KEY = 'logpulse:queue';

if (!LOGPULSE_API_KEY) {
  console.error('LOGPULSE_API_KEY environment variable is required');
  process.exit(1);
}

const sha256 = (value) => crypto.createHash('sha256').update(value).digest();
const expectedApiKeyHash = sha256(LOGPULSE_API_KEY);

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

function requireApiKey(req, res, next) {
  const providedKey = req.get('x-api-key');
  if (!providedKey) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  const providedHash = sha256(providedKey);
  if (!crypto.timingSafeEqual(expectedApiKeyHash, providedHash)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  return next();
}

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
const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 2000,
  standardHeaders: true,
  legacyHeaders: false,
});

app.use(express.static(distDir));
app.get('/', (req, res, next) => {
  if (existsSync(path.join(distDir, 'index.html'))) return res.sendFile(path.join(distDir, 'index.html'));
  return next();
});

app.get('/health', async (req, res) => {
  try {
    await client.ping();
    res.status(200).json({ status: 'ok', elastic: 'connected' });
  } catch {
    res.status(503).json({ status: 'error', elastic: 'disconnected' });
  }
});

app.use('/logs', apiLimiter, requireApiKey);

app.post('/logs', express.json({ limit: '10kb' }), async (req, res) => {
  const parsed = LogSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ errors: formatZodErrors(parsed.error.issues) });
  }

  try {
  await redis.rpush(QUEUE_KEY, JSON.stringify(parsed.data));
  return res.status(202).json({ status: 'queued' });
}
catch (error) {
    console.error('Failed to enqueue log:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

app.get('/logs/stats', async (req, res) => {
  try {
    const [esResult, queueDepth] = await Promise.all([
      client.search({
        index: LOGS_INDEX,
        size: 0,
        track_total_hits: true,
        aggs: {
          by_level: {
            terms: { field: 'level.keyword', size: 10 },
          },
          by_service: {
            terms: { field: 'service.keyword', size: 50 },
            aggs: {
              errors: { filter: { term: { 'level.keyword': 'ERROR' } } },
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
      redis.llen(QUEUE_KEY).catch(() => 0),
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

    const timeline = (esResult.aggregations?.timeline?.buckets ?? []).map((bucket) => ({
      timestamp: bucket.key_as_string,
      count: bucket.doc_count,
    }));

    return res.status(200).json({ total, queueDepth, byLevel, services, timeline });
  } catch (error) {
    const errorType = error?.meta?.body?.error?.type;
    if (errorType === 'index_not_found_exception') {
      const queueDepth = await redis.llen(QUEUE_KEY).catch(() => 0);
      return res.status(200).json({
        total: 0,
        queueDepth,
        byLevel: { INFO: 0, WARN: 0, ERROR: 0, DEBUG: 0 },
        services: [],
        timeline: [],
      });
    }
    console.error('Failed to query log stats:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

app.get('/logs', async (req, res) => {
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
    filter.push({ term: { 'level.keyword':level } });
  }
  if (service !== undefined) {
    filter.push({ term: { 'service.keyword': service } });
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
} catch (error) {
  console.error('Failed to connect to Elasticsearch:', error);
  process.exit(1);
}

app.listen(PORT, () => {
  console.log(`Server listening on port ${PORT}`);
});
