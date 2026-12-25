function positiveInt(value, fallback) {
  const parsed = Number.parseInt(value ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function duration(value, fallback) {
  return /^\d+[smhd]$/.test(value ?? '') ? value : fallback;
}

export const PORT = positiveInt(process.env.PORT, 3000);
export const LOGS_INDEX = process.env.LOGS_INDEX || 'app-logs';
export const LOGS_TEMPLATE_NAME = process.env.LOGS_TEMPLATE_NAME || 'logpulse-app-logs-template';
export const LOGS_RETENTION = process.env.LOGS_RETENTION || '30d';
// Set to true if you manage the index template / data stream yourself
export const SKIP_INDEX_SETUP = process.env.SKIP_INDEX_SETUP === 'true';

export const STREAM_KEY = process.env.REDIS_STREAM_KEY || 'logpulse:stream';
export const STREAM_GROUP = process.env.REDIS_STREAM_GROUP || 'logpulse-workers';
export const DLQ_STREAM_KEY = process.env.REDIS_DLQ_KEY || 'logpulse:dlq';
export const RETRY_HASH_KEY = process.env.REDIS_RETRY_KEY || 'logpulse:retries';
export const SESSION_PREFIX = process.env.REDIS_SESSION_PREFIX || 'logpulse:session:';
export const DLQ_MAX_LENGTH = positiveInt(process.env.DLQ_MAX_LENGTH, 10000);

export const MAX_QUEUE_LENGTH = positiveInt(process.env.MAX_QUEUE_LENGTH, 100000);
export const BATCH_INGEST_MAX = positiveInt(process.env.BATCH_INGEST_MAX, 100);
export const WORKER_BATCH_SIZE = positiveInt(process.env.WORKER_BATCH_SIZE, 100);
export const WORKER_MAX_RETRIES = positiveInt(process.env.WORKER_MAX_RETRIES, 5);
export const WORKER_BACKOFF_BASE_MS = positiveInt(process.env.WORKER_BACKOFF_BASE_MS, 500);
export const WORKER_BACKOFF_MAX_MS = positiveInt(process.env.WORKER_BACKOFF_MAX_MS, 30000);
export const WORKER_CLAIM_IDLE_MS = positiveInt(process.env.WORKER_CLAIM_IDLE_MS, 30000);
export const EMBEDDED_WORKER = process.env.EMBEDDED_WORKER === 'true';

export const RATE_LIMIT_INGEST_PER_MIN = positiveInt(process.env.RATE_LIMIT_INGEST_PER_MIN, 6000);
export const RATE_LIMIT_SEARCH_PER_15M = positiveInt(process.env.RATE_LIMIT_SEARCH_PER_15M, 1000);
export const RATE_LIMIT_STATS_PER_15M = positiveInt(process.env.RATE_LIMIT_STATS_PER_15M, 600);
export const RATE_LIMIT_AUTH_PER_15M = positiveInt(process.env.RATE_LIMIT_AUTH_PER_15M, 30);
export const RATE_LIMIT_HEALTH_PER_15M = positiveInt(process.env.RATE_LIMIT_HEALTH_PER_15M, 600);
// Number of reverse proxies in front of the app (Render = 1)
export const TRUST_PROXY = positiveInt(process.env.TRUST_PROXY, 1);

export const STATS_CACHE_TTL_MS = positiveInt(process.env.STATS_CACHE_TTL_MS, 5000);
export const SERVICES_LIMIT = positiveInt(process.env.SERVICES_LIMIT, 50);
export const TIMELINE_BUCKETS = positiveInt(process.env.TIMELINE_BUCKETS, 24);
export const ACTIVE_SERVICES_WINDOW = duration(process.env.ACTIVE_SERVICES_WINDOW, '24h');
export const SESSION_TTL_SECONDS = positiveInt(process.env.SESSION_TTL_SECONDS, 60 * 60 * 12);
export const SESSION_COOKIE_NAME = process.env.SESSION_COOKIE_NAME || 'logpulse_session';
