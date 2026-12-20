import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import './styles.css';

const pageSize = 20;
const keyStorage = 'logpulse-api-key';
const LEVELS = ['INFO', 'WARN', 'ERROR', 'DEBUG'];

function dateParts(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return { day: '—', time: '—' };
  const baseTime = date.toLocaleTimeString(undefined, { hour12: false });
  const ms = String(date.getMilliseconds()).padStart(3, '0');
  return {
    day: date.toLocaleDateString(undefined, { month: 'short', day: '2-digit' }),
    time: `${baseTime}.${ms}`,
  };
}

function shortTime(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  const base = date.toLocaleTimeString(undefined, { hour12: false });
  const ms = String(date.getMilliseconds()).padStart(3, '0');
  return `${base}.${ms}`;
}

function IngestionChart({ timeline }) {
  const [hovered, setHovered] = useState(null);

  if (!timeline || timeline.length === 0) {
    return <div className="chart-empty">No ingestion timeline data yet.</div>;
  }

  const width = 760;
  const height = 210;
  const padLeft = 42;
  const padRight = 14;
  const padTop = 14;
  const padBottom = 34;
  const innerW = width - padLeft - padRight;
  const innerH = height - padTop - padBottom;
  const maxVal = Math.max(1, ...timeline.map((b) => b.count));
  const step = innerW / timeline.length;
  const barW = Math.max(4, Math.min(34, step * 0.68));
  const active = hovered !== null ? timeline[hovered] : null;
  const yTicks = [0, Math.round(maxVal / 2), maxVal];
  const labelStride = Math.max(1, Math.ceil(timeline.length / 6));

  return (
    <div>
      <div style={{ minHeight: 28, marginBottom: 8, display: 'flex', alignItems: 'center' }}>
        {active ? (
          <div className="chart-tooltip">
            <span>{shortTime(active.timestamp)}</span>
            <b>{active.count.toLocaleString()} logs</b>
          </div>
        ) : (
          <span style={{ fontSize: 10, color: '#929a94' }}>Hover a bar to inspect bucket count</span>
        )}
      </div>
      <div className="chart-box">
        <svg className="chart-svg" viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" role="img" aria-label="Log ingestion timeline">
          {yTicks.map((tick) => {
            const y = padTop + innerH - (tick / maxVal) * innerH;
            return (
              <g key={tick}>
                <line className="chart-grid" x1={padLeft} y1={y} x2={width - padRight} y2={y} />
                <text className="chart-axis" x={padLeft - 8} y={y + 3} textAnchor="end">
                  {tick.toLocaleString()}
                </text>
              </g>
            );
          })}
          {timeline.map((bucket, idx) => {
            const h = Math.max(bucket.count > 0 ? 3 : 0, (bucket.count / maxVal) * innerH);
            const x = padLeft + idx * step + (step - barW) / 2;
            const y = padTop + innerH - h;
            return (
              <g key={`${bucket.timestamp}-${idx}`}>
                <rect
                  className={`chart-bar${hovered === idx ? ' hovered' : ''}`}
                  x={x}
                  y={y}
                  width={barW}
                  height={h}
                  rx="3"
                  onMouseEnter={() => setHovered(idx)}
                  onMouseLeave={() => setHovered(null)}
                />
                {(idx % labelStride === 0 || idx === timeline.length - 1) && (
                  <text className="chart-axis" x={x + barW / 2} y={height - 10} textAnchor="middle">
                    {shortTime(bucket.timestamp)}
                  </text>
                )}
              </g>
            );
          })}
        </svg>
      </div>
    </div>
  );
}

function App() {
  const [view, setView] = useState('explorer');
  const [apiKey, setApiKey] = useState(() => localStorage.getItem(keyStorage) || '');
  const [keyDraft, setKeyDraft] = useState('');
  const [keyDialog, setKeyDialog] = useState(() => !localStorage.getItem(keyStorage));
  const [query, setQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [service, setService] = useState('');
  const [level, setLevel] = useState('');
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [page, setPage] = useState(0);
  const [logs, setLogs] = useState([]);
  const [total, setTotal] = useState(0);
  const [stats, setStats] = useState({
    total: 0,
    queueDepth: 0,
    byLevel: { INFO: 0, WARN: 0, ERROR: 0, DEBUG: 0 },
    services: [],
    timeline: [],
  });
  const [statsLoaded, setStatsLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [apiHealthy, setApiHealthy] = useState(null);
  const [updated, setUpdated] = useState('Waiting for connection');
  const requestIdRef = useRef(0);

  const allServices = stats.services.map((s) => s.name);
  const errorCount = stats.byLevel?.ERROR ?? 0;
  const errorRate = stats.total > 0 ? ((errorCount / stats.total) * 100).toFixed(1) : '0.0';

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedQuery(query.trim()), 250);
    return () => clearTimeout(timer);
  }, [query]);

  useEffect(() => {
    let active = true;
    const checkHealth = async () => {
      try {
        const response = await fetch('/health');
        if (active) setApiHealthy(response.ok);
      } catch {
        if (active) setApiHealthy(false);
      }
    };
    checkHealth();
    const timer = setInterval(checkHealth, 15000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, []);

  const refresh = useCallback(async () => {
    if (!apiKey) return;
    const requestId = ++requestIdRef.current;
    setBusy(true);
    try {
      const fetchJson = async (url) => {
        const response = await fetch(url, { headers: { 'x-api-key': apiKey } });
        if (!response.ok) throw Object.assign(new Error(`Request failed (${response.status})`), { status: response.status });
        return response.json();
      };
      const params = { from: String(page * pageSize), size: String(pageSize) };
      if (service) params.service = service;
      if (level) params.level = level;
      if (debouncedQuery) params.q = debouncedQuery;

      const [nextStats, current] = await Promise.all([
        fetchJson('/logs/stats'),
        view === 'explorer' ? fetchJson(`/logs?${new URLSearchParams(params)}`) : Promise.resolve(null),
      ]);

      if (requestId !== requestIdRef.current) return;
      setStats(nextStats);
      setStatsLoaded(true);
      if (current) {
        setLogs(current.logs || []);
        setTotal(current.total || 0);
      }
      setError('');
      setUpdated(`Updated ${new Date().toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' })}`);
    } catch (cause) {
      if (requestId !== requestIdRef.current) return;
      setError(cause.status === 401 ? 'API key required or invalid' : cause.message);
      setUpdated(cause.status === 401 ? 'Authentication required' : 'Unable to refresh');
      if (cause.status === 401) setKeyDialog(true);
    } finally {
      if (requestId === requestIdRef.current) setBusy(false);
    }
  }, [apiKey, page, service, level, debouncedQuery, view]);

  useEffect(() => { refresh(); }, [refresh]);
  useEffect(() => {
    if (!autoRefresh || !apiKey) return undefined;
    const timer = setInterval(refresh, 5000);
    return () => clearInterval(timer);
  }, [autoRefresh, apiKey, refresh]);
  useEffect(() => {
    const handleKey = (event) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        const input = document.querySelector('#query');
        if (input) {
          event.preventDefault();
          input.focus();
        }
      }
    };
    document.addEventListener('keydown', handleKey);
    return () => document.removeEventListener('keydown', handleKey);
  }, []);

  const applyKey = (event) => {
    event.preventDefault();
    const nextKey = keyDraft.trim();
    if (!nextKey) return;
    localStorage.setItem(keyStorage, nextKey);
    setApiKey(nextKey); setKeyDialog(false); setPage(0);
  };
  const clearFilters = () => { setQuery(''); setService(''); setLevel(''); setPage(0); };

  return <div className="shell">
    <aside className="sidebar">
      <a className="brand" href="/" onClick={(e) => { e.preventDefault(); setView('explorer'); }}><span className="brand-icon"><i></i><i></i><i></i></span><span>log<span className="brand-light">pulse</span></span></a>
      <div className="nav-label">OBSERVABILITY</div>
      <button type="button" className={`nav-item${view === 'explorer' ? ' active' : ''}`} onClick={() => setView('explorer')}><span className="nav-symbol">▤</span> Log explorer {view === 'explorer' && <span className="nav-arrow">↗</span>}</button>
      <button type="button" className={`nav-item${view === 'graph' ? ' active' : ''}`} onClick={() => setView('graph')}><span className="nav-symbol">◔</span> Ingestion graph {view === 'graph' && <span className="nav-arrow">↗</span>}</button>
      <div className="sidebar-bottom"><div className="workspace"><span className="workspace-icon">A</span><span><b>Acme workspace</b><small>Free plan</small></span><span className="dots">···</span></div><div className="sidebar-foot">LogPulse <span>v1.0</span></div></div>
    </aside>
    <main className="main">
      <header className="topbar"><div className="breadcrumbs">Observability <span>/</span> <b>{view === 'graph' ? 'Ingestion graph' : 'Log explorer'}</b></div><div className="top-actions"><span className="region"><span className={`green-dot${apiHealthy === false ? ' offline' : ''}`}></span> {apiHealthy === false ? 'API disconnected' : apiHealthy === true ? 'API connected' : 'Checking API'}</span><button className="icon-button" aria-label="Settings" onClick={() => { setKeyDraft(apiKey); setKeyDialog(true); }}>⚙</button><span className="avatar">AK</span></div></header>
      <section className="content">
        {view === 'explorer' ? <>
          <div className="heading-row"><div><div className="eyebrow">YOUR APPLICATIONS</div><h1>Log explorer</h1><p className="subheading">Search, inspect, and follow your application logs.</p></div><div className="updated"><span className={`green-dot${error ? ' offline' : ''}`}></span><span>{updated}</span></div></div>
          <section className="metrics" aria-label="Log summary">
            <article className="metric"><div className="metric-top"><span>Total logs</span><span className="metric-glyph">▤</span></div><div className="metric-value">{statsLoaded ? stats.total.toLocaleString() : '—'}</div><div className="metric-note">Across all services</div></article>
            <article className="metric"><div className="metric-top"><span>Error logs</span><span className="metric-glyph error-glyph">!</span></div><div className="metric-value">{statsLoaded ? errorCount.toLocaleString() : '—'}</div><div className="metric-note"><span className="error-note">{statsLoaded ? `${errorRate}% of total` : 'Needs attention'}</span></div></article>
            <article className="metric"><div className="metric-top"><span>Active services</span><span className="metric-glyph">◉</span></div><div className="metric-value">{statsLoaded ? allServices.length : '—'}</div><div className="metric-note">Reporting in Elasticsearch</div></article>
          </section>
          <section className="logs-panel" id="streams">
            <div className="panel-heading"><div><h2>All logs</h2><p>Explore events from your connected services</p></div><label className="refresh-switch"><input type="checkbox" checked={autoRefresh} onChange={(event) => setAutoRefresh(event.target.checked)} /><span className="switch"></span><span>Live refresh</span></label></div>
            <div className="toolbar">
              <label className="search"><span className="search-icon">⌕</span><input id="query" type="search" placeholder="Search messages…" value={query} onChange={(event) => { setQuery(event.target.value); setPage(0); }} /><kbd>⌘ K</kbd></label>
              <label className="select-wrap"><span>Service</span><select value={service} onChange={(event) => { setService(event.target.value); setPage(0); }}><option value="">All services</option>{allServices.map((name) => <option key={name} value={name}>{name}</option>)}</select><span className="chevron">⌄</span></label>
              <label className="select-wrap"><span>Level</span><select value={level} onChange={(event) => { setLevel(event.target.value); setPage(0); }}><option value="">All levels</option>{LEVELS.map((lvl) => <option key={lvl}>{lvl}</option>)}</select><span className="chevron">⌄</span></label>
              <button className="clear-button" onClick={clearFilters}>Clear</button>
            </div>
            <div className="table-wrap"><table><thead><tr><th className="time-col">TIMESTAMP</th><th>LEVEL</th><th>SERVICE</th><th>MESSAGE</th><th className="status-col">STATUS</th></tr></thead><tbody>
              {error ? <tr><td colSpan="5" className="empty-state"><span className="empty-icon">!</span><b>{error}</b><small>{error.includes('API key') ? 'Add your API key to connect to GET /logs.' : 'Check the API connection and try again.'}</small></td></tr> : !logs.length ? <tr><td colSpan="5" className="empty-state">{busy ? <span className="loader" /> : <span className="empty-icon">⌕</span>}<b>{busy ? 'Loading logs' : 'No logs found'}</b><small>{busy ? 'Fetching the latest events.' : 'Try changing your search or filters.'}</small></td></tr> : logs.map((log, index) => {
                const date = dateParts(log.timestamp); const logLevel = LEVELS.includes(log.level) ? log.level : 'INFO';
                return <tr key={`${log.timestamp}-${index}`}><td className="timestamp">{date.day} <span>{date.time}</span></td><td><span className={`level-badge level-${logLevel}`}>{logLevel}</span></td><td className="service-name">{log.service}</td><td className="message" title={log.message}>{log.message}</td><td className={`status-code ${log.statusCode ? '' : 'none'}`}>{log.statusCode || '—'}</td></tr>;
              })}
            </tbody></table></div>
            <div className="table-footer"><span>{total.toLocaleString()} {total === 1 ? 'event' : 'events'}</span><span className="pagination"><button onClick={() => setPage((value) => Math.max(0, value - 1))} disabled={page === 0} aria-label="Previous page">←</button><span>Page {page + 1}</span><button onClick={() => setPage((value) => value + 1)} disabled={(page + 1) * pageSize >= total} aria-label="Next page">→</button></span></div>
          </section>
        </> : <>
          <div className="heading-row"><div><div className="eyebrow">INGESTION PIPELINE</div><h1>Ingestion graph</h1><p className="subheading">Log ingestion volume, level distribution, and source breakdown.</p></div><div className="updated"><span className={`green-dot${error ? ' offline' : ''}`}></span><span>{updated}</span></div></div>
          <section className="metrics metrics-4" aria-label="Ingestion summary">
            <article className="metric"><div className="metric-top"><span>Total ingested</span><span className="metric-glyph">▤</span></div><div className="metric-value">{statsLoaded ? stats.total.toLocaleString() : '—'}</div><div className="metric-note">Indexed in app-logs</div></article>
            <article className="metric"><div className="metric-top"><span>Error count</span><span className="metric-glyph error-glyph">!</span></div><div className="metric-value">{statsLoaded ? errorCount.toLocaleString() : '—'}</div><div className="metric-note"><span className="error-note">{statsLoaded ? `${errorRate}% error rate` : '—'}</span></div></article>
            <article className="metric"><div className="metric-top"><span>Active sources</span><span className="metric-glyph">◉</span></div><div className="metric-value">{statsLoaded ? allServices.length : '—'}</div><div className="metric-note">Distinct services</div></article>
            <article className="metric"><div className="metric-top"><span>Queue depth</span><span className="metric-glyph">⇄</span></div><div className="metric-value">{statsLoaded ? stats.queueDepth.toLocaleString() : '—'}</div><div className="metric-note">Pending in Redis queue</div></article>
          </section>
          <section className="graph-panel">
            <div className="panel-heading"><div><h2>Log ingestion timeline</h2><p>Bucketed automatically across the ingested timestamp range</p></div><label className="refresh-switch"><input type="checkbox" checked={autoRefresh} onChange={(event) => setAutoRefresh(event.target.checked)} /><span className="switch"></span><span>Live refresh</span></label></div>
            {error ? <div className="chart-empty">{error}</div> : <IngestionChart timeline={stats.timeline} />}
          </section>
          <div className="split-grid">
            <section className="graph-panel">
              <div className="panel-heading"><div><h2>By log level</h2><p>Share of all ingested events</p></div></div>
              <div className="level-bars">
                {LEVELS.map((lvl) => {
                  const count = stats.byLevel?.[lvl] ?? 0;
                  const pct = stats.total > 0 ? (count / stats.total) * 100 : 0;
                  return (
                    <div className="level-bar-row" key={lvl}>
                      <div className="level-bar-meta">
                        <span className={`level-badge level-${lvl}`}>{lvl}</span>
                        <span>{count.toLocaleString()} ({pct.toFixed(1)}%)</span>
                      </div>
                      <div className="level-bar-track">
                        <div className={`level-bar-fill level-fill-${lvl}`} style={{ width: `${pct}%` }} />
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
            <section className="logs-panel">
              <div className="panel-heading"><div><h2>Source details</h2><p>Per-service ingestion volume and latest event timestamp</p></div></div>
              <div className="table-wrap"><table><thead><tr><th>SERVICE</th><th>INGESTED</th><th>SHARE</th><th>ERRORS</th><th className="time-col">LATEST EVENT</th></tr></thead><tbody>
                {!stats.services.length ? (
                  <tr><td colSpan="5" className="empty-state"><b>No sources found</b><small>Ingest logs via POST /logs to populate source details.</small></td></tr>
                ) : stats.services.map((svc) => {
                  const share = stats.total > 0 ? (svc.count / stats.total) * 100 : 0;
                  const date = dateParts(svc.latestTimestamp);
                  return (
                    <tr key={svc.name}>
                      <td className="service-name">{svc.name}</td>
                      <td className="timestamp">{svc.count.toLocaleString()}</td>
                      <td><div className="share-cell"><div className="share-track"><div className="share-fill" style={{ width: `${share}%` }} /></div><span>{share.toFixed(1)}%</span></div></td>
                      <td className="timestamp" style={{ color: svc.errors > 0 ? '#cb594b' : undefined }}>{svc.errors.toLocaleString()}</td>
                      <td className="timestamp">{date.day} <span>{date.time}</span></td>
                    </tr>
                  );
                })}
              </tbody></table></div>
            </section>
          </div>
        </>}
        <footer className="page-foot"><span>LogPulse · Your logs, in focus.</span><button onClick={() => { setKeyDraft(apiKey); setKeyDialog(true); }}>API key settings <span>↗</span></button></footer>
      </section>
    </main>
    {keyDialog && <div className="dialog-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) setKeyDialog(false); }}><form className="dialog-card" onSubmit={applyKey}><button type="button" className="dialog-close" onClick={() => setKeyDialog(false)} aria-label="Close">×</button><div className="dialog-icon">⌘</div><h2>Connect your API</h2><p>Your key is stored in this browser and sent to your LogPulse API as an <code>x-api-key</code> header.</p><label htmlFor="apiKey">LogPulse API key</label><input id="apiKey" type="password" placeholder="Paste your API key" autoComplete="off" value={keyDraft} onChange={(event) => setKeyDraft(event.target.value)} autoFocus /><div className="dialog-actions"><button type="button" className="secondary" onClick={() => setKeyDialog(false)}>Cancel</button><button className="primary">Connect</button></div></form></div>}
  </div>;
}

createRoot(document.getElementById('root')).render(<App />);
