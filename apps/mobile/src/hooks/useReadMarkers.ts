import * as React from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';

export const READ_MARKERS_QUERY_KEY = ['inbox', 'read-markers'] as const;

/** conversationId -> the conversation's `lastMessageAt` at the moment this device marked it read. */
export type ReadMarkers = Record<string, string>;

/**
 * Client-side "read" tracking for conversations. There is no server-side
 * mark-as-read endpoint — `unreadCount` is only ever incremented, by the
 * inbound webhook (see apps/api/src/webhooks/webhooks.service.ts), and
 * never reset by any existing route. This hook is the only source of truth
 * for "has *this device* already looked at this conversation's latest
 * message".
 *
 * Stored as an ordinary query (not new storage plumbing) so it rides the
 * same AsyncStorage persister as every other query — see
 * src/api/persister.ts — and survives app restarts for free. It never
 * actually refetches (`queryFn` just seeds an empty object); all updates go
 * through `markConversationRead`'s `setQueryData` call.
 */
export function useReadMarkers() {
  const queryClient = useQueryClient();
  const { data } = useQuery<ReadMarkers>({
    queryKey: READ_MARKERS_QUERY_KEY,
    queryFn: () => Promise.resolve({}),
    initialData: {},
    // Stamped as "the beginning of time" rather than `Date.now()` (react-query's
    // default for initialData) — otherwise this placeholder looks newer than
    // whatever the AsyncStorage persister restores moments later (see
    // persister.ts), and restore's hydrate() only applies persisted data when
    // it's newer than what's already cached. Without this, every app launch
    // raced initialData against restoration and initialData always won,
    // silently wiping every previously-read conversation back to unread.
    initialDataUpdatedAt: 0,
    staleTime: Infinity,
    gcTime: Infinity,
  });

  const markConversationRead = React.useCallback(
    (conversationId: string, lastMessageAt: string | null) => {
      queryClient.setQueryData<ReadMarkers>(READ_MARKERS_QUERY_KEY, (prev) => ({
        ...(prev ?? {}),
        [conversationId]: lastMessageAt ?? new Date(0).toISOString(),
      }));
    },
    [queryClient],
  );

  return { readMarkers: data ?? {}, markConversationRead };
}
