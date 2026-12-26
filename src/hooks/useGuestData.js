import { useCallback, useEffect, useMemo, useState } from 'react';
import { LEVELS, PAGE_SIZE } from '../utils/format.js';

// Guest demo data lives only in this browser tab. Nothing is sent to the server.
const STORAGE_KEY = 'logpulse_guest';
const SEED_COUNT = 5;
const MAX_LOGS = 500;

const SAMPLES = [
  ['auth-service', 'INFO', 'User signed in', 200],
  ['auth-service', 'WARN', 'Repeated failed sign-in attempts', 429],
  ['payment-service', 'INFO', 'Payment captured', 201],
  ['payment-service', 'ERROR', 'Payment gateway timed out', 504],
  ['order-service', 'INFO', 'Order created', 201],
  ['order-service', 'DEBUG', 'Cache miss for product list', 200],
];

export const INGEST_TOTAL = 60;

function makeLog(id, time) {
  const [service, level, message, statusCode] = SAMPLES[Math.floor(Math.random() * SAMPLES.length)];
  return { id: `guest-${id}`, service, level, message, statusCode, timestamp: new Date(time).toISOString() };
}

// A few logs that are always there, so the dashboard is never empty
function createSession() {
  const now = Date.now();
  const logs = Array.from({ length: SEED_COUNT }, (_, i) => makeLog(`seed-${i}`, now - (i + 1) * 60000));
  return { logs, pending: 0, history: [] };
}

function addBatch(session) {
  const size = Math.min(session.pending, 1 + Math.floor(Math.random() * 6));
  const now = Date.now();
  const batch = Array.from({ length: size }, (_, i) => makeLog(`${now}-${i}`, now));
  const pending = session.pending - size;
  return {
    logs: [...batch, ...session.logs].slice(0, MAX_LOGS),
    pending,
    history: [...session.history, INGEST_TOTAL - pending],
  };
}

function save(session) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(session));
  } catch {
    // Still works in memory; it just won't survive a page reload
  }
}

function readSession() {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY));
    if (Array.isArray(saved?.logs) && Array.isArray(saved.history)) return saved;
  } catch {
    // Storage blocked or corrupted: start without a guest session
  }
  return null;
}

function buildStats(logs) {
  const byLevel = Object.fromEntries(LEVELS.map((l) => [l, 0]));
  const services = new Map();
  for (const log of logs) {
    byLevel[log.level] += 1;
    const s = services.get(log.service) ?? {
      name: log.service, count: 0, errors: 0, latestTimestamp: log.timestamp,
    };
    s.count += 1;
    if (log.level === 'ERROR') s.errors += 1;
    services.set(log.service, s);
  }

  let timeline = [];
  if (logs.length) {
    const span = Date.parse(logs[0].timestamp) - Date.parse(logs[logs.length - 1].timestamp);
    const size = Math.max(1000, Math.ceil(span / 20));
    const start = Date.parse(logs[logs.length - 1].timestamp);
    const end = Date.parse(logs[0].timestamp);
    timeline = Array.from({ length: Math.floor((end - start) / size) + 1 }, (_, i) => ({
      timestamp: new Date(start + i * size).toISOString(),
      count: 0,
    }));
    for (const log of logs) {
      timeline[Math.floor((Date.parse(log.timestamp) - start) / size)].count += 1;
    }
  }

  return {
    total: logs.length,
    byLevel,
    services: [...services.values()].sort((a, b) => b.count - a.count),
    totalServices: services.size,
    activeServiceCount: services.size,
    activeWindow: '24h',
    servicesTruncated: false,
    queueDepth: 0,
    dlqDepth: 0,
    queueError: null,
    timeline,
  };
}

export function useGuestData({ service, level, query }) {
  const [session, setSession] = useState(readSession);
  const [page, setPage] = useState(0);

  const update = useCallback((next) => {
    save(next);
    setPage(0);
    setSession(next);
  }, []);

  const start = useCallback(() => update(createSession()), [update]);
  // Back to the starting logs; also stops an ingestion in progress
  const clear = useCallback(() => update(createSession()), [update]);

  const exit = useCallback(() => {
    try {
      localStorage.removeItem(STORAGE_KEY);
    } catch {
      // nothing stored
    }
    setSession(null);
    setPage(0);
  }, []);

  // Adds to the logs already there
  const ingest = () => update({ ...session, pending: INGEST_TOTAL, history: [] });

  useEffect(() => {
    if (!session?.pending) return undefined;
    const timer = setTimeout(() => {
      const next = addBatch(session);
      save(next);
      setSession(next);
    }, 400);
    return () => clearTimeout(timer);
  }, [session]);

  const all = session?.logs;
  const stats = useMemo(() => buildStats(all ?? []), [all]);
  const filtered = (all ?? []).filter(
    (log) =>
      (!service || log.service === service) &&
      (!level || log.level === level) &&
      log.message.toLowerCase().includes(query.toLowerCase())
  );

  return {
    active: Boolean(session),
    start,
    clear,
    exit,
    canClear: Boolean(session) && (session.pending > 0 || session.logs.length > SEED_COUNT),
    ingest,
    ingesting: Boolean(session?.pending),
    history: session?.history ?? [],
    stats,
    statsLoaded: true,
    logs: filtered.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE),
    total: filtered.length,
    busy: false,
    error: '',
    updated: 'Demo data',
    page,
    hasMore: (page + 1) * PAGE_SIZE < filtered.length,
    goNextPage: () => setPage((p) => p + 1),
    goPrevPage: () => setPage((p) => Math.max(0, p - 1)),
    resetPagination: () => setPage(0),
  };
}
