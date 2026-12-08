'use client';

import * as React from 'react';
import type { MessageStatusUpdate } from '@cloudvision/shared/team-inbox';

/** How often ticks are checked while they are likely to move. */
export const STATUS_POLL_FAST_MS = 2000;
/** Fast checks before backing off, if nothing has changed (~20 s). */
export const STATUS_POLL_FAST_ROUNDS = 10;
/** The slowest a quiet thread is re-checked. */
export const STATUS_POLL_MAX_MS = 15000;

/**
 * The wait before the next check, given how many checks in a row have
 * changed nothing: 2 s for the first ~20 s, then 4 s, 8 s, and 15 s from
 * then on. Any change starts the count again.
 */
export function statusPollDelay(quietRounds: number): number {
  if (quietRounds < STATUS_POLL_FAST_ROUNDS) return STATUS_POLL_FAST_MS;
  return Math.min(STATUS_POLL_FAST_MS * 2 ** (quietRounds - STATUS_POLL_FAST_ROUNDS + 1), STATUS_POLL_MAX_MS);
}

export interface UseMessageStatusPollingOptions {
  /** The open conversation, or null when none is. */
  conversationId: string | null;
  /** The messages to ask about (see statusWatchIds). Empty means no requests. */
  ids: readonly string[];
  /** Fetches the current statuses. Rejections are swallowed; the next check retries. */
  fetchStatuses: (conversationId: string, ids: readonly string[]) => Promise<MessageStatusUpdate[]>;
  /** Receives every answer that is still for the open conversation. */
  onStatuses: (conversationId: string, statuses: MessageStatusUpdate[]) => void;
}

/**
 * Keeps the ✓ / ✓✓ / read ticks of the open thread current.
 *
 * The thread poll only asks for messages newer than the last one on screen,
 * so a status change to a message already shown never reached the browser.
 * This asks — for the few recent outgoing messages that can still change,
 * and nothing else — what their status is now.
 *
 *  - **Only when there is something to watch.** No ids, no requests: a thread
 *    whose messages are all READ (or FAILED, or inbound) costs nothing.
 *  - **Fast, then patient.** Every 2 s while a tick is likely to move, backing
 *    off to 15 s once nothing has changed for a while. A change, a new id to
 *    watch, or coming back to the tab makes it fast again.
 *  - **Only while visible.** A hidden tab does not ask; becoming visible or
 *    regaining focus asks at once.
 *  - **Never overlapping, never stale.** One request at a time, and an answer
 *    for a conversation the user has left is dropped.
 */
export function useMessageStatusPolling({
  conversationId,
  ids,
  fetchStatuses,
  onStatuses,
}: UseMessageStatusPollingOptions): void {
  const fetchRef = React.useRef(fetchStatuses);
  const onStatusesRef = React.useRef(onStatuses);
  React.useEffect(() => {
    fetchRef.current = fetchStatuses;
    onStatusesRef.current = onStatuses;
  }, [fetchStatuses, onStatuses]);

  // A stable key, so re-renders that produce the same ids do not restart the timer.
  const idsKey = ids.join(',');

  React.useEffect(() => {
    if (!conversationId || !idsKey) return;
    const watched = idsKey.split(',');

    let cancelled = false;
    let inFlight = false;
    let quietRounds = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const lastSeen = new Map<string, string>();

    const schedule = (delay: number) => {
      if (timer) clearTimeout(timer);
      timer = cancelled ? null : setTimeout(() => void run(), delay);
    };

    const run = async () => {
      if (cancelled || inFlight) return;
      // Hidden: wait for visibilitychange / focus instead of asking.
      if (typeof document !== 'undefined' && document.hidden) return;
      inFlight = true;
      let changed = false;
      try {
        const statuses = await fetchRef.current(conversationId, watched);
        if (cancelled) return;
        for (const row of Array.isArray(statuses) ? statuses : []) {
          if (lastSeen.get(row.id) !== row.status) {
            if (lastSeen.has(row.id)) changed = true;
            lastSeen.set(row.id, row.status);
          }
        }
        if (Array.isArray(statuses) && statuses.length > 0) onStatusesRef.current(conversationId, statuses);
      } catch {
        // A missed check is harmless; the next one catches up.
      } finally {
        inFlight = false;
      }
      quietRounds = changed ? 0 : quietRounds + 1;
      schedule(statusPollDelay(quietRounds));
    };

    const wake = () => {
      if (document.hidden) return;
      quietRounds = 0;
      void run();
    };

    // The send response (or the thread load) already carried the current
    // status, so the first check can wait one fast interval.
    schedule(STATUS_POLL_FAST_MS);
    document.addEventListener('visibilitychange', wake);
    window.addEventListener('focus', wake);

    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
      document.removeEventListener('visibilitychange', wake);
      window.removeEventListener('focus', wake);
    };
  }, [conversationId, idsKey]);
}
