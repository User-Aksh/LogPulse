export const LEVELS = ['INFO', 'WARN', 'ERROR', 'DEBUG'];
export const PAGE_SIZE = 20;

export function dateParts(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return { day: '—', time: '—' };
  const baseTime = date.toLocaleTimeString(undefined, { hour12: false });
  const ms = String(date.getMilliseconds()).padStart(3, '0');
  return {
    day: date.toLocaleDateString(undefined, { month: 'short', day: '2-digit' }),
    time: `${baseTime}.${ms}`,
  };
}

export function spansMultipleDays(timeline) {
  if (!Array.isArray(timeline) || timeline.length < 2) return false;
  const first = new Date(timeline[0].timestamp);
  const last = new Date(timeline[timeline.length - 1].timestamp);
  if (Number.isNaN(first.getTime()) || Number.isNaN(last.getTime())) return false;
  return first.toDateString() !== last.toDateString();
}

export function formatTimelineTick(value, includeDate) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  const time = date.toLocaleTimeString(undefined, {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
  });
  if (!includeDate) return time;
  const day = date.toLocaleDateString(undefined, {
    month: 'short',
    day: '2-digit',
  });
  return `${day} ${time}`;
}

export function formatTimelineTooltip(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  const day = date.toLocaleDateString(undefined, {
    year: 'numeric',
    month: 'short',
    day: '2-digit',
  });
  const time = date.toLocaleTimeString(undefined, {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  return `${day}, ${time}`;
}
