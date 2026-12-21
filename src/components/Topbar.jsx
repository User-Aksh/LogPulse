import React from 'react';

function getHealthLabel(healthy, health) {
  if (healthy === null) return 'Checking API';
  if (healthy) return 'API & queue connected';
  if (!health) return 'API disconnected';
  const issues = [];
  if (health.elastic === 'disconnected') issues.push('Elastic');
  if (health.redis === 'disconnected' || health.queueError) issues.push('Redis');
  return issues.length ? `${issues.join(' & ')} disconnected` : 'Service degraded';
}

export function Topbar({ view, healthy, health, authenticated, onOpenLogin, onLogout }) {
  const statusLabel = getHealthLabel(healthy, health);

  return (
    <header className="topbar">
      <div className="breadcrumbs">
        Observability <span>/</span>{' '}
        <b>{view === 'graph' ? 'Ingestion graph' : 'Log explorer'}</b>
      </div>
      <div className="top-actions">
        <span className="region" title={health?.queueError || undefined}>
          <span className={`green-dot${healthy === false ? ' offline' : ''}`} />
          {statusLabel}
        </span>
        {authenticated ? (
          <button type="button" className="session-button" onClick={onLogout}>
            Sign out
          </button>
        ) : (
          <button type="button" className="session-button" onClick={onOpenLogin}>
            Sign in
          </button>
        )}
      </div>
    </header>
  );
}
