import 'dotenv/config';
import Redis from 'ioredis';
import { client, testConnection } from './elasticClient.js';

const LOGS_INDEX = 'app-logs';
const QUEUE_KEY = 'logpulse:queue';
const BATCH_SIZE = 100;

const redis = new Redis(process.env.REDIS_URL);

redis.on('error', (error) => {
  console.error('Redis error:', error.message);
});

async function flushBatch(items) {
  if (!items.length) return;

  const operations = [];
  for (const raw of items) {
    try {
      const doc = JSON.parse(raw);
      operations.push({ index: { _index: LOGS_INDEX } }, doc);
    } catch {
      console.error('Skipping invalid JSON payload from queue');
    }
  }

  if (!operations.length) return;

  const result = await client.bulk({ operations });
  if (result.errors) {
    const failed = result.items.filter((item) => item.index?.error).length;
    console.error(`Bulk index completed with ${failed} error(s)`);
  }
}

async function run() {
  await testConnection();
  await redis.ping();
  console.log('Worker listening on Redis queue:', QUEUE_KEY);

  let running = true;
  const shutdown = () => {
    running = false;
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  while (running) {
    try {
      const res = await redis.blpop(QUEUE_KEY, 2);
      if (!res) continue;

      const batch = [res[1]];
      if (BATCH_SIZE > 1) {
        const extra = await redis.lpop(QUEUE_KEY, BATCH_SIZE - 1);
        if (Array.isArray(extra)) {
          batch.push(...extra);
        } else if (extra) {
          batch.push(extra);
        }
      }

      await flushBatch(batch);
    } catch (error) {
      console.error('Worker loop error:', error);
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }

  await redis.quit();
}

run().catch((error) => {
  console.error('Worker failed to start:', error);
  process.exit(1);
});
