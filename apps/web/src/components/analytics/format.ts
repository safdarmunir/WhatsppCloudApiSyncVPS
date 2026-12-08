import type { AnalyticsBucket } from '@cloudvision/shared/analytics';

/**
 * Display helpers for analytics. Every one of them turns "no data" into an
 * em dash rather than 0%, NaN or Infinity — a rate over nothing is unknown,
 * not zero.
 */

export const EMPTY = '—';

export function formatCount(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return EMPTY;
  return value.toLocaleString();
}

/** Compact form for chart axes and dense tiles: 1.2k, 3.4M. */
export function formatCompact(value: number): string {
  if (!Number.isFinite(value)) return EMPTY;
  return new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 }).format(value);
}

/** A fraction in [0, 1] as a percentage. */
export function formatRate(value: number | null | undefined, digits = 1): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return EMPTY;
  // Number() drops a trailing ".0": 75% rather than 75.0%, but 66.7% kept.
  return `${Number((value * 100).toFixed(digits))}%`;
}

/** Signed relative change: "+12%", "−8%", or null when not comparable. */
export function formatChange(value: number | null | undefined): string | null {
  if (value === null || value === undefined || !Number.isFinite(value)) return null;
  const pct = Math.round(value * 100);
  if (pct === 0) return '0%';
  return `${pct > 0 ? '+' : '−'}${Math.abs(pct)}%`;
}

/** A duration in milliseconds, at the precision a person reads it. */
export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return EMPTY;
  // Sub-10-second values (AI latency, automation runs) keep one decimal so a
  // 0.4s provider call is not shown as "0s".
  if (ms < 100) return '<0.1s';
  if (ms < 10_000) return `${Number((ms / 1000).toFixed(1))}s`;
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) {
    const rest = seconds % 60;
    return rest ? `${minutes}m ${rest}s` : `${minutes}m`;
  }
  const hours = Math.floor(minutes / 60);
  if (hours < 48) {
    const rest = minutes % 60;
    return rest ? `${hours}h ${rest}m` : `${hours}h`;
  }
  return `${Math.round(hours / 24)}d`;
}

/** Bucket keys come from the API in the workspace zone; format them as-is. */
export function formatBucket(bucket: string, kind: AnalyticsBucket, style: 'short' | 'long' = 'short'): string {
  const [date, time] = bucket.split('T');
  const [y, m, d] = (date ?? '').split('-').map(Number) as [number, number, number];
  // Built in UTC and formatted in UTC so the label is exactly the API's wall-clock bucket.
  const instant = new Date(Date.UTC(y, m - 1, d, time ? Number(time.slice(0, 2)) : 0));
  if (kind === 'hour') {
    return instant.toLocaleTimeString(undefined, { hour: 'numeric', timeZone: 'UTC' });
  }
  const label = instant.toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    ...(style === 'long' ? { year: 'numeric' } : {}),
    timeZone: 'UTC',
  });
  return kind === 'week' && style === 'long' ? `Week of ${label}` : label;
}

export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return EMPTY;
  return new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

export function formatDay(day: string): string {
  const [y, m, d] = day.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

export function humanize(value: string): string {
  const lower = value.replace(/_/g, ' ').toLowerCase();
  return lower.charAt(0).toUpperCase() + lower.slice(1);
}
