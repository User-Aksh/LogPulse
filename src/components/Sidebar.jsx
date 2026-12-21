import React from 'react';

export function Sidebar({ view, onSelectView, authenticated, onLogout }) {
  return (
    <aside className="sidebar">
      <a
        className="brand"
        href="/"
        onClick={(e) => {
          e.preventDefault();
          onSelectView('explorer');
        }}
      >
        <span className="brand-icon">
          <i />
          <i />
          <i />
        </span>
        <span>
          log<span className="brand-light">pulse</span>
        </span>
      </a>
      <div className="nav-label">OBSERVABILITY</div>
      <button
        type="button"
        className={`nav-item${view === 'explorer' ? ' active' : ''}`}
        onClick={() => onSelectView('explorer')}
      >
        <span className="nav-symbol">▤</span> Log explorer{' '}
        {view === 'explorer' && <span className="nav-arrow">↗</span>}
      </button>
      <button
        type="button"
        className={`nav-item${view === 'graph' ? ' active' : ''}`}
        onClick={() => onSelectView('graph')}
      >
        <span className="nav-symbol">◔</span> Ingestion graph{' '}
        {view === 'graph' && <span className="nav-arrow">↗</span>}
      </button>
      <div className="sidebar-bottom">
        {authenticated && (
          <button type="button" className="nav-item muted" onClick={onLogout}>
            <span className="nav-symbol">↪</span> Sign out
          </button>
        )}
        <div className="sidebar-foot">
          LogPulse <span>v1.0</span>
        </div>
      </div>
    </aside>
  );
}
