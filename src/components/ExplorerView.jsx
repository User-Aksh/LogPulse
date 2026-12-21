import React from 'react';
import { dateParts, LEVELS } from '../utils/format.js';

export function ExplorerView({
  stats,
  statsLoaded,
  logs,
  total,
  busy,
  error,
  updated,
  autoRefresh,
  setAutoRefresh,
  isVisible,
  query,
  onQueryChange,
  service,
  onServiceChange,
  level,
  onLevelChange,
  onClearFilters,
  page,
  hasMore,
  onPrevPage,
  onNextPage,
}) {
  const allServices = stats.services.map((s) => s.name);
  const errorCount = stats.byLevel?.ERROR ?? 0;
  const errorRate = stats.total > 0 ? ((errorCount / stats.total) * 100).toFixed(1) : '0.0';
  const activeCount = stats.activeServiceCount ?? allServices.length;
  const activeWindow = stats.activeWindow || '24h';

  return (
    <>
      <div className="heading-row">
        <div>
          <div className="eyebrow">YOUR APPLICATIONS</div>
          <h1>Log explorer</h1>
          <p className="subheading">Search, inspect, and follow your application logs.</p>
        </div>
        <div className="updated">
          <span className={`green-dot${error ? ' offline' : ''}`} />
          <span>{!isVisible && autoRefresh ? 'Paused (tab hidden)' : updated}</span>
        </div>
      </div>

      <section className="metrics" aria-label="Log summary">
        <article className="metric">
          <div className="metric-top">
            <span>Total logs</span>
            <span className="metric-glyph">▤</span>
          </div>
          <div className="metric-value">
            {statsLoaded ? stats.total.toLocaleString() : '—'}
          </div>
          <div className="metric-note">Across all services</div>
        </article>
        <article className="metric">
          <div className="metric-top">
            <span>Error logs</span>
            <span className="metric-glyph error-glyph">!</span>
          </div>
          <div className="metric-value">
            {statsLoaded ? errorCount.toLocaleString() : '—'}
          </div>
          <div className="metric-note">
            <span className="error-note">
              {statsLoaded ? `${errorRate}% of total` : 'Needs attention'}
            </span>
          </div>
        </article>
        <article className="metric">
          <div className="metric-top">
            <span>Active services</span>
            <span className="metric-glyph">◉</span>
          </div>
          <div className="metric-value">
            {statsLoaded ? activeCount.toLocaleString() : '—'}
          </div>
          <div className="metric-note">
            {statsLoaded
              ? `Reporting in last ${activeWindow}${
                  stats.totalServices > activeCount
                    ? ` · ${stats.totalServices.toLocaleString()} all-time`
                    : ''
                }`
              : 'Reporting in Elasticsearch'}
          </div>
        </article>
      </section>

      <section className="logs-panel" id="streams">
        <div className="panel-heading">
          <div>
            <h2>All logs</h2>
            <p>Explore events from your connected services</p>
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

        <div className="toolbar">
          <label className="search">
            <span className="search-icon">⌕</span>
            <input
              id="query"
              type="search"
              placeholder="Search messages…"
              value={query}
              onChange={(event) => onQueryChange(event.target.value)}
            />
            <kbd>⌘ K</kbd>
          </label>
          <label className="select-wrap">
            <span>Service</span>
            <select
              value={service}
              onChange={(event) => onServiceChange(event.target.value)}
            >
              <option value="">All services</option>
              {allServices.map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
            <span className="chevron">⌄</span>
          </label>
          <label className="select-wrap">
            <span>Level</span>
            <select value={level} onChange={(event) => onLevelChange(event.target.value)}>
              <option value="">All levels</option>
              {LEVELS.map((lvl) => (
                <option key={lvl}>{lvl}</option>
              ))}
            </select>
            <span className="chevron">⌄</span>
          </label>
          <button type="button" className="clear-button" onClick={onClearFilters}>
            Clear
          </button>
        </div>

        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th className="time-col">TIMESTAMP</th>
                <th>LEVEL</th>
                <th>SERVICE</th>
                <th>MESSAGE</th>
                <th className="status-col">STATUS</th>
              </tr>
            </thead>
            <tbody>
              {error ? (
                <tr>
                  <td colSpan="5" className="empty-state">
                    <span className="empty-icon">!</span>
                    <b>{error}</b>
                    <small>
                      {error.includes('Session')
                        ? 'Sign in with your read key to view logs.'
                        : 'Check the API connection and try again.'}
                    </small>
                  </td>
                </tr>
              ) : !logs.length ? (
                <tr>
                  <td colSpan="5" className="empty-state">
                    {busy ? (
                      <span className="loader" />
                    ) : (
                      <span className="empty-icon">⌕</span>
                    )}
                    <b>{busy ? 'Loading logs' : 'No logs found'}</b>
                    <small>
                      {busy
                        ? 'Fetching the latest events.'
                        : 'Try changing your search or filters.'}
                    </small>
                  </td>
                </tr>
              ) : (
                logs.map((log, index) => {
                  const date = dateParts(log.timestamp);
                  const logLevel = LEVELS.includes(log.level) ? log.level : 'INFO';
                  return (
                    <tr key={log.id || `${log.timestamp}-${index}`}>
                      <td className="timestamp">
                        {date.day} <span>{date.time}</span>
                      </td>
                      <td>
                        <span className={`level-badge level-${logLevel}`}>{logLevel}</span>
                      </td>
                      <td className="service-name">{log.service}</td>
                      <td className="message" title={log.message}>
                        {log.message}
                      </td>
                      <td className={`status-code ${log.statusCode ? '' : 'none'}`}>
                        {log.statusCode || '—'}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        <div className="table-footer">
          <span>
            {total.toLocaleString()} {total === 1 ? 'event' : 'events'}
            {stats.servicesTruncated ? ` · showing top ${allServices.length} services` : ''}
          </span>
          <span className="pagination">
            <button
              type="button"
              onClick={onPrevPage}
              disabled={page === 0}
              aria-label="Previous page"
            >
              ←
            </button>
            <span>Page {page + 1}</span>
            <button
              type="button"
              onClick={onNextPage}
              disabled={!hasMore}
              aria-label="Next page"
            >
              →
            </button>
          </span>
        </div>
      </section>
    </>
  );
}
