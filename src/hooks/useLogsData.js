import { useCallback, useEffect, useRef, useState } from 'react';
import { PAGE_SIZE } from '../utils/format.js';

const EMPTY_STATS = {
  total: 0,
  queueDepth: null,
  dlqDepth: null,
  maxQueueLength: null,
  queueError: null,
  byLevel: { INFO: 0, WARN: 0, ERROR: 0, DEBUG: 0 },
  services: [],
  activeWindow: '24h',
  activeServiceCount: 0,
  totalServices: 0,
  servicesTruncated: false,
  timeline: [],
  generatedAt: null,
};

const CLIENT_STATS_TTL_MS = 5000;

export function useLogsData({
  authenticated,
  isVisible,
  view,
  service,
  level,
  debouncedQuery,
  autoRefresh,
  onUnauthorized,
}) {
  const [cursorStack, setCursorStack] = useState([null]);
  const [nextCursor, setNextCursor] = useState(null);
  const [hasMore, setHasMore] = useState(false);
  const [logs, setLogs] = useState([]);
  const [total, setTotal] = useState(0);
  const [stats, setStats] = useState(EMPTY_STATS);
  const [statsLoaded, setStatsLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [updated, setUpdated] = useState('Waiting for sign-in');

  const requestIdRef = useRef(0);
  const lastStatsFetchRef = useRef(0);

  const page = cursorStack.length - 1;
  const currentCursor = cursorStack[page] ?? null;

  const resetPagination = useCallback(() => {
    setCursorStack([null]);
    setNextCursor(null);
    setHasMore(false);
  }, []);

  const goNextPage = useCallback(() => {
    if (!hasMore || !nextCursor) return;
    setCursorStack((prev) => [...prev, nextCursor]);
  }, [hasMore, nextCursor]);

  const goPrevPage = useCallback(() => {
    setCursorStack((prev) => (prev.length > 1 ? prev.slice(0, -1) : prev));
  }, []);

  const fetchStats = useCallback(async (force = false) => {
    const now = Date.now();
    if (!force && now - lastStatsFetchRef.current < CLIENT_STATS_TTL_MS) {
      return null;
    }
    const response = await fetch('/logs/stats', { credentials: 'same-origin' });
    if (!response.ok) {
      throw Object.assign(new Error(`Request failed (${response.status})`), {
        status: response.status,
      });
    }
    lastStatsFetchRef.current = now;
    return response.json();
  }, []);

  const fetchLogs = useCallback(async () => {
    const params = { size: String(PAGE_SIZE) };
    if (currentCursor) params.cursor = currentCursor;
    if (service) params.service = service;
    if (level) params.level = level;
    if (debouncedQuery) params.q = debouncedQuery;

    const response = await fetch(`/logs?${new URLSearchParams(params)}`, {
      credentials: 'same-origin',
    });
    if (!response.ok) {
      throw Object.assign(new Error(`Request failed (${response.status})`), {
        status: response.status,
      });
    }
    return response.json();
  }, [currentCursor, service, level, debouncedQuery]);

  const refresh = useCallback(
    async ({ forceStats = false } = {}) => {
      if (!authenticated) return;
      const requestId = ++requestIdRef.current;
      setBusy(true);
      try {
        const [nextStats, currentLogs] = await Promise.all([
          fetchStats(forceStats),
          view === 'explorer' ? fetchLogs() : Promise.resolve(null),
        ]);

        if (requestId !== requestIdRef.current) return;
        if (nextStats) {
          setStats(nextStats);
          setStatsLoaded(true);
        }
        if (currentLogs) {
          setLogs(currentLogs.logs || []);
          setTotal(currentLogs.total || 0);
          setNextCursor(currentLogs.nextCursor || null);
          setHasMore(Boolean(currentLogs.hasMore));
        }
        setError('');
        setUpdated(
          `Updated ${new Date().toLocaleTimeString(undefined, {
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
          })}`
        );
      } catch (cause) {
        if (requestId !== requestIdRef.current) return;
        if (cause.status === 401) {
          setError('Session expired. Please sign in again.');
          setUpdated('Authentication required');
          onUnauthorized();
        } else {
          setError(cause.message);
          setUpdated('Unable to refresh');
        }
      } finally {
        if (requestId === requestIdRef.current) setBusy(false);
      }
    },
    [authenticated, fetchStats, fetchLogs, view, onUnauthorized]
  );

  // Fetch when filters, page, view, or auth change
  useEffect(() => {
    if (!authenticated) return;
    refresh({ forceStats: !statsLoaded });
  }, [authenticated, refresh, statsLoaded]);

  // Poll only when autoRefresh is on, user is signed in, AND the tab is visible
  useEffect(() => {
    if (!autoRefresh || !authenticated || !isVisible) return undefined;
    refresh({ forceStats: true });
    const timer = setInterval(() => {
      refresh({ forceStats: true });
    }, 5000);
    return () => clearInterval(timer);
  }, [autoRefresh, authenticated, isVisible, refresh]);

  const clearData = useCallback(() => {
    setLogs([]);
    setTotal(0);
    setStats(EMPTY_STATS);
    setStatsLoaded(false);
    resetPagination();
    setError('');
    setUpdated('Waiting for sign-in');
    lastStatsFetchRef.current = 0;
  }, [resetPagination]);

  return {
    logs,
    total,
    stats,
    statsLoaded,
    busy,
    error,
    updated,
    page,
    hasMore,
    goNextPage,
    goPrevPage,
    resetPagination,
    refresh,
    clearData,
  };
}
