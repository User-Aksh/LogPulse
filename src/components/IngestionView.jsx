import React from 'react';
import { dateParts, LEVELS } from '../utils/format.js';
import { IngestionChart } from './IngestionChart.jsx';

export function IngestionView({
  stats,
  statsLoaded,
  error,
  updated,
  autoRefresh,
  setAutoRefresh,
  isVisible,
}) {
  const errorCount = stats.byLevel?.ERROR ?? 0;
  const errorRate = stats.total > 0 ? ((errorCount / stats.total) * 100).toFixed(1) : '0.0';
  const activeCount = stats.activeServiceCount ?? stats.services.length;
  const activeWindow = stats.activeWindow || '24h';
  const queueUnavailable = statsLoaded && stats.queueDepth === null;

  return (
    <>
      <div className="heading-row">
        <div>
          <div className="eyebrow">INGESTION PIPELINE</div>
          <h1>Ingestion graph</h1>
          <p className="subheading">
            Log ingestion volume, level distribution, and source breakdown.
          </p>
        </div>
        <div className="updated">
          <span className={`green-dot${error || queueUnavailable ? ' offline' : ''}`} />
          <span>{!isVisible && autoRefresh ? 'Paused (tab hidden)' : updated}</span>
        </div>
      </div>

      <section className="metrics metrics-4" aria-label="Ingestion summary">
        <article className="metric">
          <div className="metric-top">
            <span>Total ingested</span>
            <span className="metric-glyph">▤</span>
          </div>
          <div className="metric-value">
            {statsLoaded ? stats.total.toLocaleString() : '—'}
          </div>
          <div className="metric-note">Indexed in app-logs</div>
        </article>
        <article className="metric">
          <div className="metric-top">
            <span>Error count</span>
            <span className="metric-glyph error-glyph">!</span>
          </div>
          <div className="metric-value">
            {statsLoaded ? errorCount.toLocaleString() : '—'}
          </div>
          <div className="metric-note">
            <span className="error-note">{statsLoaded ? `${errorRate}% error rate` : '—'}</span>
          </div>
        </article>
        <article className="metric">
          <div className="metric-top">
            <span>Active sources</span>
            <span className="metric-glyph">◉</span>
          </div>
          <div className="metric-value">
            {statsLoaded ? activeCount.toLocaleString() : '—'}
          </div>
          <div className="metric-note">
            {statsLoaded
              ? `Last ${activeWindow} (${(stats.totalServices ?? activeCount).toLocaleString()} all-time)`
              : 'Distinct services'}
          </div>
        </article>
        <article className="metric">
          <div className="metric-top">
            <span>Queue depth</span>
            <span className="metric-glyph">⇄</span>
          </div>
          <div className="metric-value">
            {!statsLoaded || queueUnavailable ? '—' : stats.queueDepth.toLocaleString()}
          </div>
          <div className="metric-note">
            {queueUnavailable ? (
              <span className="error-note">{stats.queueError || 'Redis unavailable'}</span>
            ) : statsLoaded && stats.dlqDepth > 0 ? (
              <span className="error-note">
                {stats.dlqDepth.toLocaleString()} in dead-letter stream
              </span>
            ) : (
              'Pending in Redis stream'
            )}
          </div>
        </article>
      </section>

      <section className="graph-panel">
        <div className="panel-heading">
          <div>
            <h2>Log ingestion timeline</h2>
            <p>Bucketed automatically across the ingested timestamp range</p>
          </div>
          <label className="refresh-switch">
            <input
              type="checkbox"
              checked={autoRefresh}
              onChange={(event) => setAutoRefresh(event.target.checked)}
            />
            <span className="switch" />
            <span>Live refresh</span>
          </label>
        </div>
        {error ? (
          <div className="chart-empty">{error}</div>
        ) : (
          <IngestionChart timeline={stats.timeline} />
        )}
      </section>

      <div className="split-grid">
        <section className="graph-panel">
          <div className="panel-heading">
            <div>
              <h2>By log level</h2>
              <p>Share of all ingested events</p>
            </div>
          </div>
          <div className="level-bars">
            {LEVELS.map((lvl) => {
              const count = stats.byLevel?.[lvl] ?? 0;
              const pct = stats.total > 0 ? (count / stats.total) * 100 : 0;
              return (
                <div className="level-bar-row" key={lvl}>
                  <div className="level-bar-meta">
                    <span className={`level-badge level-${lvl}`}>{lvl}</span>
                    <span>
                      {count.toLocaleString()} ({pct.toFixed(1)}%)
                    </span>
                  </div>
                  <div className="level-bar-track">
                    <div
                      className={`level-bar-fill level-fill-${lvl}`}
                      style={{ width: `${pct}%` }}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        </section>

        <section className="logs-panel">
          <div className="panel-heading">
            <div>
              <h2>Source details</h2>
              <p>
                Per-service ingestion volume and latest event timestamp
                {stats.servicesTruncated ? ` (top ${stats.services.length})` : ''}
              </p>
            </div>
          </div>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>SERVICE</th>
                  <th>INGESTED</th>
                  <th>SHARE</th>
                  <th>ERRORS</th>
                  <th className="time-col">LATEST EVENT</th>
                </tr>
              </thead>
              <tbody>
                {!stats.services.length ? (
                  <tr>
                    <td colSpan="5" className="empty-state">
                      <b>No sources found</b>
                      <small>Ingest logs via POST /logs to populate source details.</small>
                    </td>
                  </tr>
                ) : (
                  stats.services.map((svc) => {
                    const share = stats.total > 0 ? (svc.count / stats.total) * 100 : 0;
                    const date = dateParts(svc.latestTimestamp);
                    return (
                      <tr key={svc.name}>
                        <td className="service-name">{svc.name}</td>
                        <td className="timestamp">{svc.count.toLocaleString()}</td>
                        <td>
                          <div className="share-cell">
                            <div className="share-track">
                              <div className="share-fill" style={{ width: `${share}%` }} />
                            </div>
                            <span>{share.toFixed(1)}%</span>
                          </div>
                        </td>
                        <td
                          className="timestamp"
                          style={{ color: svc.errors > 0 ? '#cb594b' : undefined }}
                        >
                          {svc.errors.toLocaleString()}
                        </td>
                        <td className="timestamp">
                          {date.day} <span>{date.time}</span>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </section>
      </div>
    </>
  );
}
