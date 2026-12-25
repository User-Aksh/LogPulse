# LogPulse

Redis-buffered log ingestion and search, backed by Elasticsearch, with a React dashboard.

Services `POST` logs to LogPulse and get a `202` straight away. Logs are queued in a Redis
Stream, and a worker writes them to Elasticsearch in batches, so slow or unavailable storage
never blocks your applications and **a log that was accepted is not lost** if Elasticsearch fails.

```text
Your services ──POST /logs (write key)──▶ Express API ──XADD──▶ Redis Stream
                                                                    │ XREADGROUP (batches)
Dashboard ◀── GET /logs, /logs/stats (session cookie / read key) ── Worker ──_bulk──▶ Elasticsearch
                                                                    │ (failed after retries)
                                                                    ▼
                                                              Dead-letter stream
```

## How reliability works
- Entries are removed from Redis only **after** Elasticsearch confirms the write.
- Failures are retried with backoff. Entries that fail permanently (e.g. bad mapping) or exceed
  `WORKER_MAX_RETRIES` go to the dead-letter stream (`logpulse:dlq`) instead of being dropped.
- Every log gets an ID at ingestion and is indexed with `create`, so retries never create duplicates.
- When the queue reaches `MAX_QUEUE_LENGTH`, `POST /logs` returns `503` with `Retry-After`
  (backpressure) rather than exhausting Redis memory.
- Logs live in an Elasticsearch **data stream** with automatic retention (`LOGS_RETENTION`).

## Quick start
```bash
npm install
cp .env.example .env     # then fill in the values (generate keys with: openssl rand -hex 32)
npm run build            # builds the dashboard into dist/
npm start                # API + dashboard (+ worker when EMBEDDED_WORKER=true)
# or, with EMBEDDED_WORKER=false, in a second terminal:
npm run worker
```
Open `http://localhost:3000` and sign in with the **read key**.

## Authentication
| Key | Used by | Can |
| --- | --- | --- |
| `LOGPULSE_WRITE_KEY` | your services (`x-api-key` header) | `POST /logs`, `POST /logs/batch` only |
| `LOGPULSE_READ_KEY` | you, on the dashboard login (or the `x-api-key` header for scripts) | `GET /logs`, `GET /logs/stats` only |

Dashboard sign-in creates a server-side session (HttpOnly, SameSite=Lax cookie). The key is
never stored in the browser.

## API
| Method | Path | Auth | Notes |
| --- | --- | --- | --- |
| `POST` | `/logs` | write key | `{service, level, message, statusCode?, timestamp?}` → `202 {status, id}` |
| `POST` | `/logs/batch` | write key | `{logs: [...]}` up to `BATCH_INGEST_MAX` → `202 {status, count}` |
| `GET` | `/logs` | read key / session | `q`, `service`, `level`, `size` (≤100), `cursor` → `{total, logs, hasMore, nextCursor}` |
| `GET` | `/logs/stats` | read key / session | totals, per-level, per-service, timeline, queue + dead-letter depth |
| `POST` | `/auth/login` · `/auth/logout`, `GET /auth/session` | – | dashboard sessions |
| `GET` | `/health` | – | Elasticsearch + Redis status (503 if either is down) |
| `GET` | `/healthz` | – | liveness only: always 200 while the process is up |

`level` is `INFO`, `WARN`, `ERROR` or `DEBUG` (case-insensitive). `timestamp` is ISO-8601 and
defaults to now. Paginate by passing the previous response's `nextCursor` as `cursor`.

```js
// fire-and-forget helper for your own services
export function logEvent({ service, level, message, statusCode }) {
  fetch(`${process.env.LOGPULSE_URL}/logs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': process.env.LOGPULSE_WRITE_KEY },
    body: JSON.stringify({ service, level, message, statusCode }),
  }).catch(() => {}); // never let logging break your app
}
```

## Deploying on Render (single web service)
- **Build command:** `npm install && npm run build`  ·  **Start command:** `npm start`
- **Health check path:** `/healthz` (not `/health`, so a brief Elasticsearch blip doesn't restart the app)
- **Environment:** `ELASTIC_NODE`, `ELASTIC_API_KEY`, `REDIS_URL`, `LOGPULSE_WRITE_KEY`,
  `LOGPULSE_READ_KEY`, and **`EMBEDDED_WORKER=true`** (without it nothing drains the queue).
- Set the keys in the Render dashboard; `.env` is not deployed.

### Upgrading from an older version
1. Older versions wrote to a **regular index** named `app-logs`. This version needs a data
   stream, which cannot share that name. If startup stops with "A regular Elasticsearch index
   named …", either set `LOGS_INDEX` to a new name (e.g. `logpulse-logs`) or delete the old index
   if you don't need its logs.
2. Replace `LOGPULSE_API_KEY` with the two new keys.
3. Old entries in the Redis list `logpulse:queue` are no longer read. Drain or delete it.
4. Your Elasticsearch API key must be allowed to manage index templates and create the data
   stream. If startup fails with a 403, either grant that or create the template once with an
   admin key and set `SKIP_INDEX_SETUP=true`.

## Operations
```bash
redis-cli XLEN logpulse:stream                   # backlog waiting to be indexed
redis-cli XLEN logpulse:dlq                      # logs that could not be indexed
redis-cli XRANGE logpulse:dlq - + COUNT 5        # inspect why (fields: reason, error, payload)
```
The dashboard's Ingestion view shows queue depth and dead-letter count.

## Development
```bash
npm run dev     # Vite dev server (proxies /logs, /auth, /health to localhost:3000)
npm test        # API + worker integration tests (needs Redis; TEST_REDIS_URL to override)
node scripts/send-test-log.js     # send sample logs (set LOGPULSE_URL and LOGPULSE_WRITE_KEY)
k6 run -e KEY=<write key> scripts/load.k6.js
```
