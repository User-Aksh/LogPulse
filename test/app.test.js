// Integration tests: real Redis, stubbed Elasticsearch.
// Run with:  npm test      (needs Redis; set TEST_REDIS_URL to override redis://127.0.0.1:6379)
import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import Redis from 'ioredis';

// Isolated key names so tests never touch real data. Must be set BEFORE importing app code.
const suffix = Math.random().toString(36).slice(2, 8);
process.env.REDIS_STREAM_KEY = `test:${suffix}:stream`;
process.env.REDIS_DLQ_KEY = `test:${suffix}:dlq`;
process.env.REDIS_RETRY_KEY = `test:${suffix}:retries`;
process.env.REDIS_SESSION_PREFIX = `test:${suffix}:session:`;
process.env.REDIS_STREAM_GROUP = `test-${suffix}`;
process.env.ELASTIC_NODE = 'http://127.0.0.1:9'; // never contacted: tests inject a stub
process.env.WORKER_CLAIM_IDLE_MS = '200';
process.env.WORKER_BACKOFF_BASE_MS = '50';
process.env.WORKER_BACKOFF_MAX_MS = '200';

const REDIS_URL = process.env.TEST_REDIS_URL || 'redis://127.0.0.1:6379';
process.env.REDIS_URL = REDIS_URL; // the worker opens its own connection from this
const WRITE_KEY = 'test-write-key-0123456789abcdef';
const READ_KEY = 'test-read-key-0123456789abcdef';

const cfg = await import('../config.js');
const { createApp } = await import('../app.js');
const { startWorker } = await import('../worker.js');

async function redisAvailable() {
  const probe = new Redis(REDIS_URL, { lazyConnect: true, retryStrategy: () => null });
  probe.on('error', () => {});
  try {
    await probe.connect();
    await probe.ping();
    return true;
  } catch {
    return false;
  } finally {
    probe.disconnect();
  }
}

const redisOk = await redisAvailable();
if (!redisOk) console.warn(`Redis not reachable at ${REDIS_URL}: skipping integration tests.`);

function makeEs() {
  const es = {
    calls: [],
    pingError: null,
    searchError: null,
    searchResult: { hits: { total: { value: 0 }, hits: [] }, aggregations: {} },
    async ping() {
      if (es.pingError) throw es.pingError;
      return true;
    },
    async search(params) {
      es.calls.push(params);
      if (es.searchError) throw es.searchError;
      return typeof es.searchResult === 'function' ? es.searchResult(params) : es.searchResult;
    },
  };
  return es;
}

const indexMissing = () =>
  Object.assign(new Error('missing'), {
    meta: { body: { error: { type: 'index_not_found_exception' } } },
  });

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(check, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await sleep(50);
  }
  throw new Error('Timed out waiting for condition');
}

describe('LogPulse', { skip: !redisOk }, () => {
  let redis;

  before(() => {
    redis = new Redis(REDIS_URL);
  });

  async function cleanup() {
    await redis.del(cfg.STREAM_KEY, cfg.DLQ_STREAM_KEY, cfg.RETRY_HASH_KEY);
    const keys = await redis.keys(`${cfg.SESSION_PREFIX}*`);
    if (keys.length) await redis.del(...keys);
  }

  beforeEach(cleanup);
  after(async () => {
    await cleanup();
    redis.disconnect();
  });

  const servers = [];
  after(async () => {
    await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
  });

  async function startApp(config = {}) {
    const es = makeEs();
    const app = createApp({
      redis,
      es,
      writeKey: WRITE_KEY,
      readKey: READ_KEY,
      config,
      cookieSecure: false,
      distDir: '/nonexistent',
    });
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    servers.push(server);
    const base = `http://127.0.0.1:${server.address().port}`;
    server.closeAllConnections?.();
    return { es, base };
  }

  const json = (body) => ({
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const withKey = (key, init = {}) => ({
    ...init,
    headers: { ...(init.headers || {}), 'x-api-key': key },
  });
  const validLog = { service: 'api', level: 'ERROR', message: 'Upstream timeout', statusCode: 502 };

  describe('health', () => {
    test('/healthz is always ok', async () => {
      const { base } = await startApp();
      const res = await fetch(`${base}/healthz`);
      assert.equal(res.status, 200);
    });

    test('/health reports both dependencies', async () => {
      const { base } = await startApp();
      const res = await fetch(`${base}/health`);
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { status: 'ok', elastic: 'connected', redis: 'connected' });
    });

    test('/health returns 503 when Elasticsearch is down', async () => {
      const { base, es } = await startApp();
      es.pingError = new Error('down');
      const res = await fetch(`${base}/health`);
      assert.equal(res.status, 503);
      const body = await res.json();
      assert.equal(body.elastic, 'disconnected');
      assert.equal(body.redis, 'connected');
    });
  });

  describe('auth', () => {
    test('session is 401 without a cookie', async () => {
      const { base } = await startApp();
      assert.equal((await fetch(`${base}/auth/session`)).status, 401);
    });

    test('login rejects wrong key and the write key', async () => {
      const { base } = await startApp();
      assert.equal((await fetch(`${base}/auth/login`, json({ apiKey: 'nope' }))).status, 401);
      assert.equal((await fetch(`${base}/auth/login`, json({ apiKey: WRITE_KEY }))).status, 401);
      assert.equal((await fetch(`${base}/auth/login`, json({}))).status, 400);
    });

    test('login with the read key sets an HttpOnly cookie that unlocks the API; logout revokes it', async () => {
      const { base } = await startApp();
      const login = await fetch(`${base}/auth/login`, json({ apiKey: READ_KEY }));
      assert.equal(login.status, 200);

      const setCookie = login.headers.getSetCookie()[0];
      assert.match(setCookie, /HttpOnly/);
      assert.match(setCookie, /SameSite=Lax/);
      const cookie = setCookie.split(';')[0];
      const token = cookie.split('=')[1];

      // Redis must not hold the raw token
      const keys = await redis.keys(`${cfg.SESSION_PREFIX}*`);
      assert.equal(keys.length, 1);
      assert.ok(!keys[0].includes(token));

      assert.equal((await fetch(`${base}/auth/session`, { headers: { cookie } })).status, 200);
      assert.equal((await fetch(`${base}/logs`, { headers: { cookie } })).status, 200);
      assert.equal((await fetch(`${base}/logs/stats`, { headers: { cookie } })).status, 200);

      const logout = await fetch(`${base}/auth/logout`, { method: 'POST', headers: { cookie } });
      assert.equal(logout.status, 200);
      assert.match(logout.headers.getSetCookie()[0], /Max-Age=0/);
      assert.equal((await fetch(`${base}/auth/session`, { headers: { cookie } })).status, 401);
      assert.equal((await fetch(`${base}/logs`, { headers: { cookie } })).status, 401);
    });

    test('malformed cookies never cause a 500', async () => {
      const { base } = await startApp();
      const res = await fetch(`${base}/auth/session`, {
        headers: { cookie: 'logpulse_session=%E0%A4%A; other=%zz' },
      });
      assert.equal(res.status, 401);
    });

    test('only failed sign-ins are rate limited', async () => {
      const { base } = await startApp({ RATE_LIMIT_AUTH_PER_15M: 3 });
      for (let i = 0; i < 5; i += 1) {
        // successful logins never count...
        assert.equal((await fetch(`${base}/auth/login`, json({ apiKey: READ_KEY }))).status, 200);
      }
      const statuses = [];
      for (let i = 0; i < 5; i += 1) {
        statuses.push((await fetch(`${base}/auth/login`, json({ apiKey: 'bad' }))).status);
      }
      // ...but repeated failures are throttled
      assert.deepEqual(statuses, [401, 401, 401, 429, 429]);
    });
  });

  describe('ingestion', () => {
    test('requires the write key; the read key cannot ingest', async () => {
      const { base } = await startApp();
      assert.equal((await fetch(`${base}/logs`, json(validLog))).status, 401);
      assert.equal(
        (await fetch(`${base}/logs`, withKey(READ_KEY, json(validLog)))).status,
        401
      );
      assert.equal(await redis.xlen(cfg.STREAM_KEY), 0);
    });

    test('valid log is queued to the stream with an id', async () => {
      const { base } = await startApp();
      const res = await fetch(`${base}/logs`, withKey(WRITE_KEY, json(validLog)));
      assert.equal(res.status, 202);
      const body = await res.json();
      assert.equal(body.status, 'queued');
      assert.match(body.id, /^[0-9a-f-]{36}$/);

      const entries = await redis.xrange(cfg.STREAM_KEY, '-', '+');
      assert.equal(entries.length, 1);
      const fields = Object.fromEntries(
        entries[0][1].reduce((acc, v, i, arr) => (i % 2 ? acc : [...acc, [v, arr[i + 1]]]), [])
      );
      assert.equal(fields.id, body.id);
      const payload = JSON.parse(fields.payload);
      assert.equal(payload.id, body.id);
      assert.equal(payload.service, 'api');
      assert.equal(payload.level, 'ERROR');
      assert.equal(payload.statusCode, 502);
      assert.ok(!Number.isNaN(Date.parse(payload.timestamp)));
    });

    test('rejects invalid payloads and unknown fields', async () => {
      const { base } = await startApp();
      const bad = [
        {},
        { ...validLog, level: 'LOUD' },
        { ...validLog, message: '' },
        { ...validLog, statusCode: 99 },
        { ...validLog, extra: 'field' },
        { ...validLog, timestamp: 'yesterday' },
      ];
      for (const body of bad) {
        const res = await fetch(`${base}/logs`, withKey(WRITE_KEY, json(body)));
        assert.equal(res.status, 400, JSON.stringify(body));
      }
      assert.equal(await redis.xlen(cfg.STREAM_KEY), 0);
    });

    test('accepts lowercase levels and offset timestamps, normalising both', async () => {
      const { base } = await startApp();
      const res = await fetch(
        `${base}/logs`,
        withKey(
          WRITE_KEY,
          json({ ...validLog, level: 'warn', timestamp: '2026-12-25T10:00:00+05:30' })
        )
      );
      assert.equal(res.status, 202);
      const [, fieldArray] = (await redis.xrange(cfg.STREAM_KEY, '-', '+'))[0];
      const payload = JSON.parse(fieldArray[fieldArray.indexOf('payload') + 1]);
      assert.equal(payload.level, 'WARN');
      assert.equal(payload.timestamp, '2026-12-25T04:30:00.000Z');
    });

    test('malformed JSON gives 400', async () => {
      const { base } = await startApp();
      const res = await fetch(`${base}/logs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': WRITE_KEY },
        body: '{not json',
      });
      assert.equal(res.status, 400);
    });

    test('batch queues everything or nothing', async () => {
      const { base } = await startApp();
      const ok = await fetch(
        `${base}/logs/batch`,
        withKey(WRITE_KEY, json({ logs: [validLog, { ...validLog, level: 'INFO' }] }))
      );
      assert.equal(ok.status, 202);
      assert.equal((await ok.json()).count, 2);
      assert.equal(await redis.xlen(cfg.STREAM_KEY), 2);

      const bad = await fetch(
        `${base}/logs/batch`,
        withKey(WRITE_KEY, json({ logs: [validLog, { ...validLog, level: 'NOPE' }] }))
      );
      assert.equal(bad.status, 400);
      assert.equal(await redis.xlen(cfg.STREAM_KEY), 2); // unchanged
    });

    test('applies backpressure when the queue is full', async () => {
      const { base } = await startApp({ MAX_QUEUE_LENGTH: 2 });
      const send = () => fetch(`${base}/logs`, withKey(WRITE_KEY, json(validLog)));
      assert.equal((await send()).status, 202);
      assert.equal((await send()).status, 202);
      const full = await send();
      assert.equal(full.status, 503);
      assert.equal(full.headers.get('retry-after'), '5');
      assert.equal(await redis.xlen(cfg.STREAM_KEY), 2);
    });

    test('ingest rate limit is separate from read limits', async () => {
      const { base } = await startApp({ RATE_LIMIT_INGEST_PER_MIN: 2 });
      const send = () => fetch(`${base}/logs`, withKey(WRITE_KEY, json(validLog)));
      assert.deepEqual(
        [(await send()).status, (await send()).status, (await send()).status],
        [202, 202, 429]
      );
      // Reading is unaffected by the ingest limiter
      assert.equal((await fetch(`${base}/logs`, withKey(READ_KEY))).status, 200);
    });
  });

  describe('search', () => {
    const hit = (n) => ({
      _source: {
        id: `id-${n}`,
        timestamp: `2026-12-25T10:00:0${n}.000Z`,
        '@timestamp': `2026-12-25T10:00:0${n}.000Z`,
        service: 'api',
        level: 'INFO',
        message: `message ${n}`,
      },
      sort: [Date.parse(`2026-12-25T10:00:0${n}.000Z`), `id-${n}`],
    });

    test('write key cannot read', async () => {
      const { base } = await startApp();
      assert.equal((await fetch(`${base}/logs`, withKey(WRITE_KEY))).status, 401);
      assert.equal((await fetch(`${base}/logs/stats`, withKey(WRITE_KEY))).status, 401);
      assert.equal((await fetch(`${base}/logs`)).status, 401);
    });

    test('cursor pagination reports hasMore and round-trips search_after', async () => {
      const { base, es } = await startApp();
      es.searchResult = { hits: { total: { value: 5 }, hits: [hit(5), hit(4), hit(3)] } };

      const first = await (await fetch(`${base}/logs?size=2`, withKey(READ_KEY))).json();
      assert.equal(first.total, 5);
      assert.equal(first.logs.length, 2);
      assert.equal(first.hasMore, true);
      assert.deepEqual(first.logs[0], {
        id: 'id-5',
        timestamp: '2026-12-25T10:00:05.000Z',
        service: 'api',
        level: 'INFO',
        message: 'message 5',
      });
      assert.deepEqual(JSON.parse(Buffer.from(first.nextCursor, 'base64url').toString()), hit(4).sort);

      const params = es.calls[0];
      assert.equal(params.size, 3); // page size + 1
      assert.equal(params.track_total_hits, true);
      assert.deepEqual(params.sort, [{ '@timestamp': 'desc' }, { id: 'asc' }]);
      assert.equal(params.search_after, undefined);

      es.searchResult = { hits: { total: { value: 5 }, hits: [hit(3)] } };
      const second = await (
        await fetch(`${base}/logs?size=2&cursor=${first.nextCursor}`, withKey(READ_KEY))
      ).json();
      assert.deepEqual(es.calls[1].search_after, hit(4).sort);
      assert.equal(second.hasMore, false);
      assert.equal(second.nextCursor, null);
      assert.equal(second.logs.length, 1);
    });

    test('rejects invalid cursors and params', async () => {
      const { base } = await startApp();
      for (const query of ['cursor=!!!', 'cursor=e30', 'size=0', 'size=101', 'level=LOUD', 'q=']) {
        const res = await fetch(`${base}/logs?${query}`, withKey(READ_KEY));
        assert.equal(res.status, 400, query);
      }
    });

    test('translates filters into the Elasticsearch query', async () => {
      const { base, es } = await startApp();
      await fetch(`${base}/logs?service=api&level=error&q=timeout`, withKey(READ_KEY));
      const { query } = es.calls[0];
      assert.deepEqual(query.bool.filter, [{ term: { level: 'ERROR' } }, { term: { service: 'api' } }]);
      assert.deepEqual(query.bool.must, [{ match: { message: { query: 'timeout', operator: 'and' } } }]);
    });

    test('missing index returns empty results; other ES errors return 503', async () => {
      const { base, es } = await startApp();
      es.searchError = indexMissing();
      const empty = await fetch(`${base}/logs`, withKey(READ_KEY));
      assert.equal(empty.status, 200);
      assert.deepEqual(await empty.json(), { total: 0, logs: [], hasMore: false, nextCursor: null });

      es.searchError = new Error('boom');
      assert.equal((await fetch(`${base}/logs`, withKey(READ_KEY))).status, 503);
    });
  });

  describe('stats', () => {
    const esStatsResult = {
      hits: { total: { value: 42 } },
      aggregations: {
        by_level: {
          buckets: [
            { key: 'INFO', doc_count: 37 },
            { key: 'ERROR', doc_count: 5 },
          ],
        },
        services: {
          buckets: [
            { key: 'api', doc_count: 30 },
            { key: 'web', doc_count: 12 },
          ],
          sum_other_doc_count: 3,
        },
        service_count: { value: 4 },
        active: { services: { value: 1 } },
        timeline: {
          buckets: [{ key: 1766656000000, key_as_string: '2025-12-25T09:46:40.000Z', doc_count: 3 }],
        },
      },
    };

    test('returns the shape the dashboard expects', async () => {
      const { base, es } = await startApp();
      es.searchResult = esStatsResult;
      await redis.xadd(cfg.STREAM_KEY, '*', 'id', 'a', 'payload', '{}');
      await redis.xadd(cfg.STREAM_KEY, '*', 'id', 'b', 'payload', '{}');
      await redis.xadd(cfg.DLQ_STREAM_KEY, '*', 'reason', 'x');

      const body = await (await fetch(`${base}/logs/stats`, withKey(READ_KEY))).json();
      assert.equal(body.total, 42);
      assert.deepEqual(body.byLevel, { INFO: 37, WARN: 0, ERROR: 5, DEBUG: 0 });
      assert.deepEqual(body.services, [
        { name: 'api', count: 30 },
        { name: 'web', count: 12 },
      ]);
      assert.equal(body.totalServices, 4);
      assert.equal(body.servicesTruncated, true);
      assert.equal(body.activeServiceCount, 1);
      assert.equal(body.activeWindow, '24h');
      assert.deepEqual(body.timeline, [{ timestamp: '2025-12-25T09:46:40.000Z', count: 3 }]);
      assert.equal(body.queueDepth, 2);
      assert.equal(body.dlqDepth, 1);
      assert.equal(body.maxQueueLength, cfg.MAX_QUEUE_LENGTH);
      assert.equal(body.queueError, null);
      assert.ok(!Number.isNaN(Date.parse(body.generatedAt)));
    });

    test('caches Elasticsearch aggregations but keeps queue depth live', async () => {
      const { base, es } = await startApp();
      es.searchResult = esStatsResult;
      const first = await (await fetch(`${base}/logs/stats`, withKey(READ_KEY))).json();
      await redis.xadd(cfg.STREAM_KEY, '*', 'id', 'a', 'payload', '{}');
      const second = await (await fetch(`${base}/logs/stats`, withKey(READ_KEY))).json();
      assert.equal(es.calls.length, 1);
      assert.equal(first.queueDepth, 0);
      assert.equal(second.queueDepth, 1);
    });

    test('missing index gives zeroed stats', async () => {
      const { base, es } = await startApp();
      es.searchError = indexMissing();
      const res = await fetch(`${base}/logs/stats`, withKey(READ_KEY));
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.total, 0);
      assert.deepEqual(body.timeline, []);
      assert.deepEqual(body.byLevel, { INFO: 0, WARN: 0, ERROR: 0, DEBUG: 0 });
    });
  });

  describe('worker', () => {
    function makeBulkEs(handler) {
      const es = {
        bulkCalls: [],
        async bulk({ operations }) {
          es.bulkCalls.push(operations);
          return handler(operations, es.bulkCalls.length);
        },
      };
      return es;
    }
    const ok = (operations) => ({
      errors: false,
      items: operations.filter((_, i) => i % 2 === 0).map(() => ({ create: { status: 201 } })),
    });

    async function addLog(id, overrides = {}) {
      const doc = {
        id,
        service: 's',
        level: 'INFO',
        message: 'm',
        timestamp: new Date().toISOString(),
        ...overrides,
      };
      await redis.xadd(cfg.STREAM_KEY, '*', 'id', id, 'payload', JSON.stringify(doc));
    }

    async function runWorker(es, until, timeoutMs = 15000) {
      const worker = await startWorker({ skipInit: true, esClient: es });
      try {
        await waitFor(until, timeoutMs);
      } finally {
        worker.stop();
        await worker.done;
      }
    }

    const empty = async () => (await redis.xlen(cfg.STREAM_KEY)) === 0;

    test('indexes with create + id, then acknowledges AND deletes from the stream', async () => {
      const es = makeBulkEs(ok);
      await addLog('log-1');
      await runWorker(es, empty);

      const [create, doc] = es.bulkCalls[0];
      assert.deepEqual(create, { create: { _index: cfg.LOGS_INDEX, _id: 'log-1' } });
      assert.equal(doc.id, 'log-1');
      assert.ok(doc['@timestamp']);
      assert.equal((await redis.xpending(cfg.STREAM_KEY, cfg.STREAM_GROUP))[0], 0);
      assert.equal(await redis.xlen(cfg.DLQ_STREAM_KEY), 0);
    });

    test('does not lose logs when Elasticsearch is down: retries until it recovers', async () => {
      const es = makeBulkEs((operations, call) => {
        if (call === 1) throw new Error('Elasticsearch unavailable');
        return ok(operations);
      });
      await addLog('survivor');
      await runWorker(es, empty, 20000);

      assert.ok(es.bulkCalls.length >= 2);
      assert.equal(es.bulkCalls.at(-1)[0].create._id, 'survivor');
      assert.equal(await redis.xlen(cfg.DLQ_STREAM_KEY), 0);
    });

    test('retries transient per-document failures', async () => {
      const es = makeBulkEs((operations, call) =>
        call === 1
          ? { errors: true, items: [{ create: { status: 503, error: { type: 'unavailable' } } }] }
          : ok(operations)
      );
      await addLog('transient');
      await runWorker(es, empty, 20000);
      assert.ok(es.bulkCalls.length >= 2);
      assert.equal(await redis.xlen(cfg.DLQ_STREAM_KEY), 0);
    });

    test('moves permanently bad documents to the dead-letter stream', async () => {
      const es = makeBulkEs(() => ({
        errors: true,
        items: [{ create: { status: 400, error: { type: 'mapper_parsing_exception' } } }],
      }));
      await addLog('poison');
      await runWorker(es, empty);

      const dlq = await redis.xrange(cfg.DLQ_STREAM_KEY, '-', '+');
      assert.equal(dlq.length, 1);
      const fields = dlq[0][1];
      assert.equal(fields[fields.indexOf('reason') + 1], 'permanent_index_error');
      assert.match(fields[fields.indexOf('payload') + 1], /poison/);
    });

    test('treats version conflicts (already indexed) as success', async () => {
      const es = makeBulkEs(() => ({
        errors: true,
        items: [{ create: { status: 409, error: { type: 'version_conflict_engine_exception' } } }],
      }));
      await addLog('duplicate');
      await runWorker(es, empty);
      assert.equal(await redis.xlen(cfg.DLQ_STREAM_KEY), 0);
    });

    test('dead-letters entries with unparseable payloads', async () => {
      const es = makeBulkEs(ok);
      await redis.xadd(cfg.STREAM_KEY, '*', 'id', 'junk', 'payload', '{broken');
      await runWorker(es, empty);
      const dlq = await redis.xrange(cfg.DLQ_STREAM_KEY, '-', '+');
      assert.equal(dlq.length, 1);
      assert.equal(dlq[0][1][dlq[0][1].indexOf('reason') + 1], 'invalid_json');
      assert.equal(es.bulkCalls.length, 0);
    });
  });

  describe('end to end', () => {
    test('POST /logs -> stream -> worker -> bulk index', async () => {
      const { base } = await startApp();
      const indexed = [];
      const es = {
        async bulk({ operations }) {
          for (let i = 0; i < operations.length; i += 2) indexed.push(operations[i + 1]);
          return {
            errors: false,
            items: operations.filter((_, i) => i % 2 === 0).map(() => ({ create: { status: 201 } })),
          };
        },
      };

      const { id } = await (await fetch(`${base}/logs`, withKey(WRITE_KEY, json(validLog)))).json();
      const worker = await startWorker({ skipInit: true, esClient: es });
      try {
        await waitFor(() => indexed.length === 1);
      } finally {
        worker.stop();
        await worker.done;
      }
      assert.equal(indexed[0].id, id);
      assert.equal(indexed[0].service, 'api');
      assert.equal(await redis.xlen(cfg.STREAM_KEY), 0);
    });
  });
});
