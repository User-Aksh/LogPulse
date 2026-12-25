import 'dotenv/config';
import Redis from 'ioredis';
import { createApp } from './app.js';
import { client, ensureIndexSetup, testConnection } from './elasticClient.js';
import { startWorker } from './worker.js';
import {
  EMBEDDED_WORKER,
  LOGS_INDEX,
  PORT,
  SKIP_INDEX_SETUP,
  STREAM_KEY,
} from './config.js';

function fail(message, error) {
  console.error(message);
  if (error) console.error(error);
  process.exit(1);
}

// ------------------------------------------------------------- configuration
const writeKey = process.env.LOGPULSE_WRITE_KEY;
const readKey = process.env.LOGPULSE_READ_KEY;

if (!writeKey || !readKey) {
  fail(
    'LOGPULSE_WRITE_KEY and LOGPULSE_READ_KEY are both required. ' +
      '(The old single LOGPULSE_API_KEY is no longer used.)'
  );
}
if (writeKey === readKey) {
  fail('LOGPULSE_WRITE_KEY and LOGPULSE_READ_KEY must be different values.');
}
if (writeKey.length < 16 || readKey.length < 16) {
  console.warn(
    'Warning: API keys shorter than 16 characters are easy to guess. Generate strong ones with: openssl rand -hex 32'
  );
}
if (!process.env.ELASTIC_NODE) fail('ELASTIC_NODE is required.');
if (!process.env.REDIS_URL && process.env.NODE_ENV === 'production') {
  fail('REDIS_URL is required in production.');
}

// ---------------------------------------------------------------- connections
const redisUrl = process.env.REDIS_URL || 'redis://127.0.0.1:6379';
const redis = new Redis(redisUrl, {
  // Fail fast when Redis is down instead of letting API requests hang for ~30s
  maxRetriesPerRequest: 2,
  retryStrategy: (attempt) => Math.min(attempt * 200, 2000),
});
redis.on('error', (error) => console.error('Redis error:', error.message));

try {
  await testConnection(client);
} catch (error) {
  fail('Failed to connect to Elasticsearch. Check ELASTIC_NODE and ELASTIC_API_KEY.', error);
}

try {
  await redis.ping();
} catch (error) {
  fail('Failed to connect to Redis. Check REDIS_URL.', error);
}

if (SKIP_INDEX_SETUP) {
  console.log('SKIP_INDEX_SETUP=true: not touching the index template or data stream.');
} else {
  try {
    await ensureIndexSetup(client);
  } catch (error) {
    fail(`Elasticsearch index setup failed for "${LOGS_INDEX}".`, error);
  }
}

// --------------------------------------------------------------------- worker
let worker = null;
if (EMBEDDED_WORKER) {
  // Index setup already ran above, so the worker skips it.
  worker = await startWorker({ skipInit: true });
} else {
  console.warn(
    `EMBEDDED_WORKER is not "true": this process only QUEUES logs to "${STREAM_KEY}". ` +
      'Make sure "npm run worker" is running somewhere, or set EMBEDDED_WORKER=true ' +
      '(single-service deployments such as one Render web service).'
  );
}

// ---------------------------------------------------------------------- http
const app = createApp({ redis, es: client, writeKey, readKey });
const server = app.listen(PORT, () => {
  console.log(`Server listening on port ${PORT}`);
});
// Longer than typical load balancer idle timeouts (avoids sporadic 502s behind Render/ALB)
server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;

// ------------------------------------------------------------------- shutdown
let shuttingDown = false;

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`${signal} received, shutting down gracefully...`);

  const forceExit = setTimeout(() => {
    console.error('Graceful shutdown timed out, forcing exit.');
    process.exit(1);
  }, 15_000);
  forceExit.unref();

  try {
    await new Promise((resolve) => {
      server.close(resolve);
      server.closeIdleConnections?.();
    });
    if (worker) {
      worker.stop();
      await worker.done; // lets the in-flight batch finish and be acknowledged
    }
    await redis.quit().catch(() => {});
    await client.close().catch(() => {});
    process.exit(0);
  } catch (error) {
    console.error('Error during shutdown:', error);
    process.exit(1);
  }
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
