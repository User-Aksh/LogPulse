
<div align="center">

# LogPulse

**Async, Redis-buffered log ingestion and full-text search platform backed by Elastic Cloud.**

Decouples application logging from slow database writes so your services never hang, drop logs on traffic spikes, or clutter local disks.

![Node.js](https://img.shields.io/badge/Node.js-18%2B-339933?style=flat-square&logo=node.js&logoColor=white)
![Express](https://img.shields.io/badge/Express-API-000000?style=flat-square&logo=express&logoColor=white)
![Redis](https://img.shields.io/badge/Redis-Buffer%20Queue-DC382D?style=flat-square&logo=redis&logoColor=white)
![Elasticsearch](https://img.shields.io/badge/Elastic%20Cloud-Storage%20%26%20Search-005571?style=flat-square&logo=elasticsearch&logoColor=white)
![React](https://img.shields.io/badge/React-Dashboard-61DAFB?style=flat-square&logo=react&logoColor=black)

[Architecture](#-architecture) • [Quick Start](#-quick-start) • [API Reference](#-api-reference) • [Integration](#-integrating-with-your-projects) • [Benchmarks](#-performance)

</div>

---

## Why LogPulse?

Writing logs directly to Elasticsearch from microservices breaks under load: small one-by-one HTTP writes saturate the cluster, add network latency to user requests, and drop logs during brief outages.

LogPulse solves this by splitting ingestion from storage:
* **Non-blocking ingestion** — `POST /logs` validates payloads with Zod, pushes to Redis in memory, and replies `202 Accepted` in milliseconds.
* **Burst protection** — Redis absorbs sudden traffic spikes while a separate worker drains batches into Elastic Cloud via the `_bulk` API.
* **Zero local disk clutter** — Logs live ephemerally in Redis until indexed permanently in Elastic Cloud.
* **Edge protection** — API key authentication, Helmet security headers, and separate read/write rate limiters protect your cluster.

---

## Architecture

```text
Backend Services ──(POST /logs + x-api-key)──▶ Express API (Zod + Rate Limit)
                                                     │
                                              rpush (202 Accepted)
                                                     ▼
                                               Redis Queue
                                              (logpulse:queue)
                                                     │
                                              lpop (Batch of 100)
                                                     ▼
                                               worker.js
                                                     │
                                               Bulk API Write
                                                     ▼
                                       Elastic Cloud (app-logs)
                                                     ▲
React Dashboard ───(GET /logs + x-api-key)───────────┘

```

| Layer | Responsibility |
| --- | --- |
| **`server.js`** | Auth (`x-api-key`), Zod schema validation, Helmet CSP, rate limiting, Redis producer (`POST /logs`), and search endpoint (`GET /logs`). |
| **Redis** | High-speed in-memory FIFO buffer (`logpulse:queue`) that decouples write traffic from Elasticsearch latency. |
| **`worker.js`** | Background consumer that pops queued logs in batches and performs bulk writes to Elastic Cloud. |
| **Elastic Cloud** | Persistent, searchable storage with exact keyword filtering and full-text inverted index search. |
| **`src/` (React)** | Lightweight dashboard for filtering by service/level, debounced full-text search, and live auto-refresh. |

---

## Quick Start

### Prerequisites

* **Node.js** 18+
* **Redis** (local or hosted instance)
* **Elastic Cloud** deployment (or local Elasticsearch)

### 1. Clone & Install

```bash
git clone [https://github.com/Astroslayer1/LogPulse.git](https://github.com/Astroslayer1/LogPulse.git)
cd LogPulse
npm install

```

### 2. Configure Environment

Copy `.env.example` to `.env`:

```env
PORT=3000
API_KEY=your-secret-api-key
REDIS_URL=redis://127.0.0.1:6379

ELASTIC_CLOUD_ID=your-elastic-cloud-id
ELASTIC_API_KEY=your-elastic-api-key
LOGS_INDEX=app-logs

RATE_LIMIT_MAX_POST=300
RATE_LIMIT_MAX_GET=100

```

### 3. Run Both Processes

LogPulse requires the **API server** and the **background worker** to run concurrently:

```bash
# Terminal 1 — Express API
npm start

# Terminal 2 — Background Bulk Worker
npm run worker

```

> Make sure `npm run worker` is running; otherwise logs will queue in Redis (`logpulse:queue`) without being indexed into Elasticsearch.

---

## API Reference

All `/logs` endpoints require the `x-api-key` header matching `API_KEY`.

### `POST /logs` — Ingest a Log

Queues a structured log event in Redis.

```bash
curl -X POST http://localhost:3000/logs \
  -H "Content-Type: application/json" \
  -H "x-api-key: your-secret-api-key" \
  -d '{
    "service": "payment-api",
    "level": "INFO",
    "message": "Charge succeeded",
    "statusCode": 200
  }'

```

**Response (`202 Accepted`):**

```json
{ "status": "queued" }

```

### `GET /logs` — Search & Filter Logs

Queries Elastic Cloud using exact filters and full-text keyword matching.

```bash
curl -H "x-api-key: your-secret-api-key" \
  "http://localhost:3000/logs?service=payment-api&level=ERROR&q=timeout&size=50"

```

| Query Param | Required | Description |
| --- | --- | --- |
| `service` | No | Exact service name (e.g., `auth-api`, `payment-api`) |
| `level` | No | Log severity (`INFO`, `WARN`, `ERROR`) |
| `q` | No | Full-text search inside `message` |
| `size` | No | Maximum number of results to return |

**Response (`200 OK`):**

```json
{
  "total": 1,
  "logs": [
    {
      "service": "payment-api",
      "level": "ERROR",
      "message": "Gateway timeout",
      "statusCode": 504,
      "timestamp": "2026-12-20T11:09:57.499Z"
    }
  ]
}

```

### `GET /health` — Health Check

Public endpoint used by the dashboard and uptime monitors to verify API availability.

---

## Integrating With Your Projects

Use a **fire-and-forget** helper inside your backend services so logging never adds latency to user requests or crashes your app if LogPulse is unreachable:

```js
export function logEvent({ service, level, message, statusCode }) {
  fetch(`${process.env.LOGPULSE_URL}/logs`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': process.env.LOGPULSE_KEY,
    },
    body: JSON.stringify({ service, level, message, statusCode }),
  }).catch(() => {}); // Never block or crash the main application
}

```

---

## Performance

Tested locally against a single Node.js API process and Redis instance (5,000 requests in concurrent waves of 200):

* **API throughput:** ~1,450 req/sec (`3.44s` for 5,000 requests)
* **Rate-limiter verification:** Accurately enforced window limits (`429 Too Many Requests`) before requests hit Redis
* **Queue monitoring:** Track live backlog depth anytime with:
```bash
redis-cli llen logpulse:queue

```



> **Tip:** Bump `RATE_LIMIT_MAX_POST` temporarily in `.env` when running local stress tests, then revert it for production.

---

## Roadmap

* [ ] Worker retry & dead-letter queue for failed Elastic Cloud bulk writes
* [ ] Graceful shutdown (`SIGINT` / `SIGTERM`) to flush in-flight batches
* [ ] Docker Compose setup (`api` + `worker` + `redis`)
* [ ] Retention policies (ILM) for automatic log expiry in Elastic Cloud

---

## License

MIT

