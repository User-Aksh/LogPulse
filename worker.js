import 'dotenv/config';
import Redis from 'ioredis';
import { Client } from '@elastic/elasticsearch';

const redis = new Redis(process.env.REDIS_URL);
const es = new Client({
  node: process.env.ELASTIC_NODE,
  auth: { apiKey: process.env.ELASTIC_API_KEY },
});

const QUEUE_KEY = 'logpulse:queue';
const LOGS_INDEX = process.env.LOGS_INDEX || 'app-logs';
const BATCH_SIZE = 100;
const POLL_MS = 2000;

async function flushBatch() {
  const rawLogs = [];
  for (let i = 0; i < BATCH_SIZE; i++) {
    const item = await redis.lpop(QUEUE_KEY);
    if (!item) break;
    rawLogs.push(JSON.parse(item));
  }

  if (rawLogs.length === 0) return;

  const operations = rawLogs.flatMap((doc) => [{ index: { _index: LOGS_INDEX } }, doc]);
  const bulkRes = await es.bulk({ operations });

  if (bulkRes.errors) {
    console.error('Bulk indexing had errors:', bulkRes.items.filter((x) => x.index?.error));
  } else {
    console.log(`Indexed ${rawLogs.length} logs into ${LOGS_INDEX}`);
  }
}

console.log('LogPulse worker started...');
setInterval(() => {
  flushBatch().catch((err) => console.error('Worker error:', err));
}, POLL_MS);