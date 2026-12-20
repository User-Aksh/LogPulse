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
