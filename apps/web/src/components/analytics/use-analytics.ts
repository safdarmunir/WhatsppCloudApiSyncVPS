'use client';

import * as React from 'react';

export interface RangeParams {
  range: string;
  from?: string;
  to?: string;
}

export function rangeQuery(range: RangeParams, extra: Record<string, string | number | undefined> = {}): string {
  const params = new URLSearchParams();
  params.set('range', range.range);
  if (range.range === 'custom') {
    if (range.from) params.set('from', range.from);
    if (range.to) params.set('to', range.to);
  }
  for (const [key, value] of Object.entries(extra)) {
    if (value !== undefined) params.set(key, String(value));
  }
  return params.toString();
}

export interface AnalyticsState<T> {
  data: T | null;
  error: string | null;
  loading: boolean;
}

/**
 * One analytics section's data. Each section loads on its own, so a slow or
 * failing report shows its own error without blanking the rest of the page.
 * No polling: analytics is fetched when the range changes or the user
 * presses Refresh (`reloadKey`).
 */
export function useAnalytics<T>(path: string, query: string, reloadKey: number): AnalyticsState<T> {
  const [state, setState] = React.useState<AnalyticsState<T>>({ data: null, error: null, loading: true });

  React.useEffect(() => {
    const controller = new AbortController();
    setState((previous) => ({ data: previous.data, error: null, loading: true }));
    fetch(`/api/backend/analytics/${path}?${query}`, { signal: controller.signal, cache: 'no-store' })
      .then(async (res) => {
        const body = (await res.json().catch(() => null)) as (T & { message?: unknown }) | null;
        if (!res.ok) {
          const message =
            res.status === 403
              ? 'You do not have access to this report.'
              : res.status === 400 && typeof body?.message === 'string'
                ? body.message
                : 'This report could not be loaded. Try again in a moment.';
          setState({ data: null, error: message, loading: false });
          return;
        }
        setState({ data: body as T, error: null, loading: false });
      })
      .catch((error: unknown) => {
        if (error instanceof DOMException && error.name === 'AbortError') return;
        setState({ data: null, error: 'This report could not be loaded. Check your connection and try again.', loading: false });
      });
    return () => controller.abort();
  }, [path, query, reloadKey]);

  return state;
}
