import * as React from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { ConversationSummary, MessageSummary } from '@cloudvision/shared/messaging';
import { ApiError } from '../api/client';
import { inboxApi } from '../api/endpoints';
import { uuidv4 } from '../lib/uuid';

const POLL_INTERVAL_MS = 5_000;

type MessagesQueryData = { conversation: ConversationSummary; messages: MessageSummary[] };

export function useConversationMessages(conversationId: string) {
  return useQuery({
    queryKey: ['inbox', 'conversation', conversationId, 'messages'],
    queryFn: () => inboxApi.listMessages(conversationId),
    // The route returns both `conversation` and `messages` in one response
    // (see api/endpoints/inbox.ts) — exposing both here means the header
    // (contact name/phone) and read-tracking can reuse this single request
    // instead of adding a new one.
    select: (data) => ({ messages: data.messages, conversation: data.conversation }),
    enabled: Boolean(conversationId),
    refetchInterval: POLL_INTERVAL_MS,
  });
}

export interface SendReplyVariables {
  body: string;
  /**
   * Set only when retrying a message that already failed — the id of the
   * existing (failed) bubble to flip back to "sending" in place, instead of
   * appending a new one.
   *
   * A fresh clientRequestId is still generated for the actual request
   * either way: the backend treats a repeated clientRequestId as "return
   * the existing row" rather than re-attempting the send (see
   * inbox.service.ts's sendReply — it looks up by clientRequestId before
   * ever calling Meta), so reusing the failed attempt's id on retry would
   * just silently hand back the same failure forever instead of trying
   * again.
   */
  retryMessageId?: string;
}

function buildOptimisticMessage(conversationId: string, body: string, id: string): MessageSummary {
  return {
    id,
    conversationId,
    direction: 'OUTBOUND',
    type: 'TEXT',
    status: 'PENDING',
    body,
    templateName: null,
    metaMessageId: null,
    safeErrorMessage: null,
    sentAt: null,
    deliveredAt: null,
    readAt: null,
    failedAt: null,
    createdAt: new Date().toISOString(),
  };
}

/**
 * Optimistic send: the message appears instantly (status PENDING/"sending"),
 * is swapped for the real server message on success, or flipped to FAILED
 * — with the bubble kept in place so Retry can reuse it — on failure. Same
 * shape as WhatsApp's own send flow. No backend change: this only changes
 * how the mobile client updates its local cache around the exact same
 * POST /inbox/conversations/:id/reply call as before.
 */
export function useSendReply(conversationId: string) {
  const queryClient = useQueryClient();
  const messagesKey = ['inbox', 'conversation', conversationId, 'messages'];

  return useMutation({
    mutationFn: ({ body }: SendReplyVariables) => inboxApi.sendReply(conversationId, body, uuidv4()),

    onMutate: async ({ body, retryMessageId }) => {
      const localId = retryMessageId ?? `optimistic-${uuidv4()}`;

      // Written synchronously (before the await below) so the bubble
      // appears instantly, in the same render pass as the button press —
      // matching WhatsApp's own send flow.
      queryClient.setQueryData<MessagesQueryData>(messagesKey, (current) => {
        if (!current) return current;
        if (retryMessageId) {
          return {
            ...current,
            messages: current.messages.map((message) =>
              message.id === retryMessageId
                ? { ...message, status: 'PENDING', failedAt: null, safeErrorMessage: null }
                : message,
            ),
          };
        }
        return {
          ...current,
          messages: [...current.messages, buildOptimisticMessage(conversationId, body, localId)],
        };
      });

      // Stop any in-flight refetch (e.g. the 5s poll) from clobbering the
      // optimistic write we just made.
      await queryClient.cancelQueries({ queryKey: messagesKey });

      return { localId };
    },

    onError: (error, _variables, context) => {
      if (!context) return;
      queryClient.setQueryData<MessagesQueryData>(messagesKey, (current) => {
        if (!current) return current;
        return {
          ...current,
          messages: current.messages.map((message) =>
            message.id === context.localId
              ? {
                  ...message,
                  status: 'FAILED',
                  failedAt: new Date().toISOString(),
                  safeErrorMessage: error instanceof ApiError ? error.message : 'Failed to send. Try again.',
                }
              : message,
          ),
        };
      });
    },

    onSuccess: (result, _variables, context) => {
      if (context) {
        // Keep the *local* id stable across the optimistic-to-confirmed
        // swap instead of adopting the server's real id — that's what stops
        // the FlatList row from remounting (and its "new message" entrance
        // animation from replaying) the moment a message is confirmed. See
        // MessageBubble's `isNew` prop / the seen-id tracking in
        // [conversationId].tsx. Spreading the old message first means a
        // response missing a field (shouldn't happen against the real API,
        // but keeps this robust) never blanks out already-known data.
        queryClient.setQueryData<MessagesQueryData>(messagesKey, (current) => {
          if (!current) return current;
          return {
            ...current,
            messages: current.messages.map((message) =>
              message.id === context.localId ? { ...message, ...result.message, id: message.id } : message,
            ),
          };
        });
      }
      queryClient.invalidateQueries({ queryKey: ['inbox', 'conversations'] });
    },
  });
}

/** Convenience combining both queries for the conversation detail screen. */
export function useConversation(conversationId: string) {
  const messages = useConversationMessages(conversationId);
  const sendReply = useSendReply(conversationId);
  return React.useMemo(() => ({ messages, sendReply }), [messages, sendReply]);
}
