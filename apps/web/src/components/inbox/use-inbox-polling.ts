'use client';

import * as React from 'react';

/** How often a visible inbox asks for new activity. */
export const POLL_INTERVAL_MS = 5000;

export interface UseInboxPollingOptions {
  /** The work to do on each tick. Rejections are swallowed by design. */
  onPoll: () => Promise<void>;
  /** False suspends polling entirely (e.g. the route is not mounted). */
  enabled?: boolean;
  intervalMs?: number;
}

/**
 * Keeps the inbox current without a page reload.
 *
 * Written by hand rather than by adding a data-fetching framework: this app
 * has no query/cache library, and introducing one for a single 5-second
 * refresh would be a far larger change than the feature justifies. The
 * behaviours that matter are all here:
 *
 *  - **Only while the tab is visible.** A backgrounded inbox stops asking,
 *    so an idle tab costs a workspace nothing.
 *  - **Immediately on return.** Becoming visible or regaining focus refreshes
 *    at once, so the first thing a person sees is current.
 *  - **Never overlapping.** A tick that arrives while the previous request is
 *    still in flight is skipped rather than queued.
 *  - **Always the latest callback.** `onPoll` is held in a ref, so the timer
 *    is not torn down and rebuilt every time a filter or selection changes.
 *
 * What it deliberately does not do: it never sends anything. Polling is
 * reads only, so it can never message a customer, spend outbound quota, or
 * involve the AI agent or an automation.
 */
export function useInboxPolling({ onPoll, enabled = true, intervalMs = POLL_INTERVAL_MS }: UseInboxPollingOptions): void {
  const callbackRef = React.useRef(onPoll);
  const inFlight = React.useRef(false);

  React.useEffect(() => {
    callbackRef.current = onPoll;
  }, [onPoll]);

  React.useEffect(() => {
    if (!enabled) return;

    let cancelled = false;

    const run = async () => {
      if (cancelled || inFlight.current) return;
      if (typeof document !== 'undefined' && document.hidden) return;
      inFlight.current = true;
      try {
        await callbackRef.current();
      } catch {
        // A failed refresh is not worth interrupting anyone for; the next
        // tick tries again.
      } finally {
        inFlight.current = false;
      }
    };

    const timer = setInterval(() => void run(), intervalMs);

    const onVisibility = () => {
      if (!document.hidden) void run();
    };
    const onFocus = () => void run();

    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('focus', onFocus);

    return () => {
      cancelled = true;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('focus', onFocus);
    };
  }, [enabled, intervalMs]);
}
