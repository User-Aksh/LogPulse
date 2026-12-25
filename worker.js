import 'dotenv/config';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Redis from 'ioredis';
import { client, ensureIndexSetup, testConnection } from './elasticClient.js';
import {
  DLQ_MAX_LENGTH,
  DLQ_STREAM_KEY,
  LOGS_INDEX,
  RETRY_HASH_KEY,
  STREAM_GROUP,
  STREAM_KEY,
  WORKER_BACKOFF_BASE_MS,
  WORKER_BACKOFF_MAX_MS,
  WORKER_BATCH_SIZE,
  WORKER_CLAIM_IDLE_MS,
  WORKER_MAX_RETRIES,
} from './config.js';

const CONSUMER_NAME =
  process.env.WORKER_CONSUMER_NAME ||
  `${os.hostname()}-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function computeBackoffMs(attempt) {
  const safeAttempt = Math.max(1, attempt);
  const delay = WORKER_BACKOFF_BASE_MS * 2 ** (safeAttempt - 1);
  return Math.min(WORKER_BACKOFF_MAX_MS, delay);
}

function parseFieldArray(fieldArray) {
  const fields = {};
  for (let i = 0; i < fieldArray.length; i += 2) {
    fields[fieldArray[i]] = fieldArray[i + 1];
  }
  return fields;
}

function parseStreamResponse(response) {
  if (!Array.isArray(response) || response.length === 0) return [];
  const entries = [];
  for (const [, messages] of response) {
    for (const [id, fieldArray] of messages) {
      entries.push({ id, fields: parseFieldArray(fieldArray) });
    }
  }
  return entries;
}

function parseAutoClaimResponse(response) {
  if (!Array.isArray(response) || !Array.isArray(response[1])) return [];
  return response[1]
    .filter((item) => Array.isArray(item) && Array.isArray(item[1]))
    .map(([id, fieldArray]) => ({ id, fields: parseFieldArray(fieldArray) }));
}

function isDuplicateError(actionResult) {
  const status = actionResult?.status;
  const type = actionResult?.error?.type;
  return status === 409 || type === 'version_conflict_engine_exception';
}

function isPermanentError(actionResult) {
  const status = Number(actionResult?.status);
  if (!Number.isFinite(status)) return false;
  // 408 (timeout), 409 (conflict/duplicate), and 429 (throttled) are not permanent bad-document errors
  return status >= 400 && status < 500 && status !== 408 && status !== 409 && status !== 429;
}

async function ensureConsumerGroup(redis) {
  try {
    await redis.xgroup('CREATE', STREAM_KEY, STREAM_GROUP, '0', 'MKSTREAM');
    console.log(`Created consumer group "${STREAM_GROUP}" on stream "${STREAM_KEY}"`);
  } catch (error) {
    if (error?.message?.includes('BUSYGROUP')) {
      return;
    }
    throw error;
  }
}

async function moveToDlq(redis, entry, reason, attempts, errorDetail) {
  // Write to DLQ first so a crash before XACK never drops the message
  await redis.xadd(
    DLQ_STREAM_KEY,
    'MAXLEN',
    '~',
    String(DLQ_MAX_LENGTH),
    '*',
    'originalId',
    entry.id,
    'docId',
    entry.fields.id || '',
    'reason',
    reason,
    'attempts',
    String(attempts),
    'error',
    typeof errorDetail === 'string' ? errorDetail : JSON.stringify(errorDetail),
    'payload',
    entry.fields.payload || '',
    'failedAt',
    new Date().toISOString()
  );
}

async function acknowledge(redis, ids) {
  if (!ids.length) return;
  await redis.xack(STREAM_KEY, STREAM_GROUP, ...ids);
  // XACK alone never removes entries: delete them so Redis memory stays flat
  // and XLEN reflects the real backlog (used for queue depth + backpressure).
  await redis.xdel(STREAM_KEY, ...ids);
  await redis.hdel(RETRY_HASH_KEY, ...ids);
}

async function flushBatch(redis, es, entries) {
  if (!entries.length) return { transientFailures: 0, maxAttempt: 0 };

  const ackIds = [];
  const operations = [];
  const validEntries = [];

  for (const entry of entries) {
    const raw = entry.fields.payload;
    if (typeof raw !== 'string' || !raw.length) {
      console.error(`Moving stream entry ${entry.id} to DLQ: missing payload`);
      await moveToDlq(redis, entry, 'missing_payload', 1, 'Stream entry has no payload field');
      ackIds.push(entry.id);
      continue;
    }

    try {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Payload must be a JSON object');
      }
      const docId = parsed.id || entry.fields.id || entry.id;
      const doc = {
        ...parsed,
        id: docId,
        '@timestamp': parsed['@timestamp'] || parsed.timestamp || new Date().toISOString(),
      };
      operations.push({ create: { _index: LOGS_INDEX, _id: docId } }, doc);
      validEntries.push(entry);
    } catch (error) {
      console.error(`Moving stream entry ${entry.id} to DLQ: invalid JSON`);
      await moveToDlq(redis, entry, 'invalid_json', 1, error.message);
      ackIds.push(entry.id);
    }
  }

  let transientFailures = 0;
  let maxAttempt = 0;

  if (operations.length > 0) {
    const result = await es.bulk({ operations });
    const items = result.items || [];

    for (let i = 0; i < validEntries.length; i += 1) {
      const entry = validEntries[i];
      const actionResult = items[i]?.create || items[i]?.index;

      if (!actionResult?.error) {
        ackIds.push(entry.id);
        continue;
      }

      if (isDuplicateError(actionResult)) {
        // Already indexed on an earlier attempt; safe to acknowledge idempotently
        ackIds.push(entry.id);
        continue;
      }

      const attempts = await redis.hincrby(RETRY_HASH_KEY, entry.id, 1);

      if (isPermanentError(actionResult)) {
        console.error(`Permanent index error for entry ${entry.id}; moving to DLQ`);
        await moveToDlq(redis, entry, 'permanent_index_error', attempts, actionResult.error);
        ackIds.push(entry.id);
        continue;
      }

      if (attempts >= WORKER_MAX_RETRIES) {
        console.error(`Entry ${entry.id} exceeded ${WORKER_MAX_RETRIES} retries; moving to DLQ`);
        await moveToDlq(redis, entry, 'max_retries_exceeded', attempts, actionResult.error);
        ackIds.push(entry.id);
        continue;
      }

      transientFailures += 1;
      maxAttempt = Math.max(maxAttempt, attempts);
      console.warn(
        `Transient index error for entry ${entry.id} (attempt ${attempts}/${WORKER_MAX_RETRIES}); leaving pending for retry`
      );
    }
  }

  await acknowledge(redis, ackIds);
  return { transientFailures, maxAttempt };
}

export async function startWorker({
  skipInit = false,
  registerSignalHandlers = false,
  esClient = client,
} = {}) {
  // Dedicated connection so blocking XREADGROUP calls never stall API requests
  const redis = new Redis(process.env.REDIS_URL);
  redis.on('error', (error) => {
    console.error('Worker Redis error:', error.message);
  });

  if (!skipInit) {
    await testConnection(esClient);
    await ensureIndexSetup(esClient);
  }
  await redis.ping();
  await ensureConsumerGroup(redis);
  console.log(
    `Worker "${CONSUMER_NAME}" consuming stream "${STREAM_KEY}" (group: "${STREAM_GROUP}", DLQ: "${DLQ_STREAM_KEY}")`
  );

  let running = true;
  let consecutiveFailures = 0;

  const stop = () => {
    running = false;
  };

  if (registerSignalHandlers) {
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
  }

  const loopPromise = (async () => {
    try {
      while (running) {
        try {
          // First reclaim any stale pending entries left behind by crashed or retrying consumers
          const claimedRaw = await redis.xautoclaim(
            STREAM_KEY,
            STREAM_GROUP,
            CONSUMER_NAME,
            WORKER_CLAIM_IDLE_MS,
            '0-0',
            'COUNT',
            WORKER_BATCH_SIZE
          );
          let entries = parseAutoClaimResponse(claimedRaw);

          if (entries.length === 0) {
            const readRaw = await redis.xreadgroup(
              'GROUP',
              STREAM_GROUP,
              CONSUMER_NAME,
              'COUNT',
              WORKER_BATCH_SIZE,
              'BLOCK',
              2000,
              'STREAMS',
              STREAM_KEY,
              '>'
            );
            entries = parseStreamResponse(readRaw);
          }

          if (entries.length === 0) {
            consecutiveFailures = 0;
            continue;
          }

          const { transientFailures, maxAttempt } = await flushBatch(redis, esClient, entries);
          if (transientFailures > 0) {
            consecutiveFailures = maxAttempt;
            await sleep(computeBackoffMs(consecutiveFailures));
          } else {
            consecutiveFailures = 0;
          }
        } catch (error) {
          if (!running) break;
          consecutiveFailures += 1;
          const delay = computeBackoffMs(consecutiveFailures);
          console.error(`Worker loop error (backoff ${delay}ms):`, error.message);
          await sleep(delay);
        }
      }
    } finally {
      await redis.quit().catch(() => {});
    }
  })();

  return { stop, done: loopPromise };
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  startWorker({ registerSignalHandlers: true })
    .then(({ done }) => done)
    .catch((error) => {
      console.error('Worker failed to start:', error);
      process.exit(1);
    });
}
