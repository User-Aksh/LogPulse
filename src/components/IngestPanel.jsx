import React from 'react';
import { INGEST_TOTAL } from '../hooks/useGuestData.js';

// Guest demo buttons plus a live step graph that is only shown while logs are arriving
export function IngestPanel({ ingesting, history, canClear, onIngest, onClear, onExit }) {
  const count = history[history.length - 1] ?? 0;
  const x = (i) => (i / Math.max(history.length, 20)) * 400;
  const y = (v) => 76 - (v / INGEST_TOTAL) * 70;
  const path = history.reduce((d, v, i) => `${d} V${y(v)} H${x(i + 1)}`, `M0 ${y(0)}`);

  return (
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 10, flexWrap: 'wrap', marginBottom: 18 }}>
      {ingesting && (
        <div className="graph-panel" style={{ flex: '1 1 240px', margin: 0, padding: 12 }}>
          <svg viewBox="0 0 400 80" width="100%" height="80" preserveAspectRatio="none" aria-hidden="true">
            <path d={`${path} V80 H0 Z`} fill="#318c63" fillOpacity="0.14" />
            <path d={path} fill="none" stroke="#318c63" strokeWidth="2" vectorEffect="non-scaling-stroke" />
          </svg>
          <div role="status">
            <span className="metric-value">{count}</span>
            <span className="metric-note"> of {INGEST_TOTAL} logs ingested</span>
          </div>
        </div>
      )}
      <button type="button" className="ingest-button" onClick={onIngest} disabled={ingesting}>
        {ingesting ? 'Ingesting…' : 'Ingest'}
      </button>
      <button type="button" className="session-button" onClick={onClear} disabled={!canClear}>
        Clear logs
      </button>
      <button type="button" className="link-button" onClick={onExit}>
        Exit demo
      </button>
    </div>
  );
}
