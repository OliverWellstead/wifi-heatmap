export function formatMbps(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return '—';
  if (value >= 100) return value.toFixed(0);
  if (value >= 10) return value.toFixed(1);
  return value.toFixed(2);
}

export function formatMs(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return '—';
  if (value >= 100) return value.toFixed(0);
  if (value >= 10) return value.toFixed(1);
  return value.toFixed(1);
}

export function formatCount(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return '—';
  if (value >= 10000) return `${(value / 1000).toFixed(0)}k`;
  return Math.round(value).toLocaleString('en-US');
}

export function timeAgo(ts: number): string {
  const seconds = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (seconds < 5) return 'just now';
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  return `${days}d ago`;
}

export function formatCountdown(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes}:${seconds.toString().padStart(2, '0')}`;
}

/** e.g. "20:00–24:00" (midnight ends the day rather than wrapping to 00:00). */
export function timeWindowLabel(start: number): string {
  const end = (start + 4) % 24;
  return `${String(start).padStart(2, '0')}:00–${String(end === 0 ? 24 : end).padStart(2, '0')}:00`;
}

/** Compact tab label, e.g. "20–24". */
export function timeTabLabel(start: number): string {
  const end = (start + 4) % 24;
  return `${String(start).padStart(2, '0')}–${String(end === 0 ? 24 : end).padStart(2, '0')}`;
}
