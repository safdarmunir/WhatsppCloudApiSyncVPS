import { useQuery } from '@tanstack/react-query';
import { inboxApi } from '../api/endpoints';

const POLL_INTERVAL_MS = 15_000;

/**
 * There is no server-side "new message" push (no WebSocket/SSE gateway in
 * the API — see apps/api/src/inbox). Polling is the only way this list ever
 * updates short of a manual pull-to-refresh.
 */
export function useConversations(options: { archived?: boolean } = {}) {
  return useQuery({
    queryKey: ['inbox', 'conversations', { archived: options.archived ?? false }],
    queryFn: () => inboxApi.listConversations({ archived: options.archived }),
    select: (data) => data.conversations,
    refetchInterval: POLL_INTERVAL_MS,
  });
}
