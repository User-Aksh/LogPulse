function positiveInt(value, fallback) {
  const parsed = Number.parseInt(value ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export const PORT = positiveInt(process.env.PORT, 3000);
export const LOGS_INDEX = process.env.LOGS_INDEX || 'app-logs';
export const LOGS_TEMPLATE_NAME = process.env.LOGS_TEMPLATE_NAME || 'logpulse-app-logs-template';
export const LOGS_RETENTION = process.env.LOGS_RETENTION || '30d';

export const STREAM_KEY = process.env.REDIS_STREAM_KEY || 'logpulse:stream';
export const STREAM_GROUP = process.env.REDIS_STREAM_GROUP || 'logpulse-workers';
export const DLQ_STREAM_KEY = process.env.REDIS_DLQ_KEY || 'logpulse:dlq';
export const RETRY_HASH_KEY = process.env.REDIS_RETRY_KEY || 'logpulse:retries';

export const MAX_QUEUE_LENGTH = positiveInt(process.env.MAX_QUEUE_LENGTH, 100000);
export const WORKER_BATCH_SIZE = positiveInt(process.env.WORKER_BATCH_SIZE, 100);
export const WORKER_MAX_RETRIES = positiveInt(process.env.WORKER_MAX_RETRIES, 5);
export const WORKER_BACKOFF_BASE_MS = positiveInt(process.env.WORKER_BACKOFF_BASE_MS, 500);
export const WORKER_BACKOFF_MAX_MS = positiveInt(process.env.WORKER_BACKOFF_MAX_MS, 30000);
export const WORKER_CLAIM_IDLE_MS = positiveInt(process.env.WORKER_CLAIM_IDLE_MS, 30000);

export const STATS_CACHE_TTL_MS = positiveInt(process.env.STATS_CACHE_TTL_MS, 5000);
export const SESSION_TTL_SECONDS = positiveInt(process.env.SESSION_TTL_SECONDS, 60 * 60 * 12);
export const SESSION_COOKIE_NAME = process.env.SESSION_COOKIE_NAME || 'logpulse_session';
export const ACTIVE_SERVICES_WINDOW = process.env.ACTIVE_SERVICES_WINDOW || '24h';
export const EMBEDDED_WORKER = process.env.EMBEDDED_WORKER === 'true';
