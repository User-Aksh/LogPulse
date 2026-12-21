import React, { useState } from 'react';
import {
  formatTimelineTick,
  formatTimelineTooltip,
  spansMultipleDays,
} from '../utils/format.js';

export function IngestionChart({ timeline }) {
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
  const includeDate = spansMultipleDays(timeline);
  const labelStride = Math.max(1, Math.ceil(timeline.length / (includeDate ? 5 : 6)));

  return (
    <div>
      <div style={{ minHeight: 28, marginBottom: 8, display: 'flex', alignItems: 'center' }}>
        {active ? (
          <div className="chart-tooltip">
            <span>{formatTimelineTooltip(active.timestamp)}</span>
            <b>{active.count.toLocaleString()} logs</b>
          </div>
        ) : (
          <span style={{ fontSize: 10, color: '#929a94' }}>
            Hover a bar to inspect bucket count
          </span>
        )}
      </div>
      <div className="chart-box">
        <svg
          className="chart-svg"
          viewBox={`0 0 ${width} ${height}`}
          preserveAspectRatio="none"
          role="img"
          aria-label="Log ingestion timeline"
        >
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
                  <text
                    className="chart-axis"
                    x={x + barW / 2}
                    y={height - 10}
                    textAnchor="middle"
                  >
                    {formatTimelineTick(bucket.timestamp, includeDate)}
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
