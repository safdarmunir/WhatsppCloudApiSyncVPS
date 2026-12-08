import type { ConversationSummary, MessageSummary } from '@cloudvision/shared/messaging';
import { apiRequest } from '../client';

/**
 * The API returns the full conversation list / full message thread in one
 * response — there is no server-side pagination on either route today (see
 * apps/api/src/inbox/inbox.controller.ts). Screens window these client-side
 * (FlatList) rather than faking a page/pageSize contract the backend
 * doesn't actually support.
 */
export function listConversations(options: { archived?: boolean } = {}): Promise<{ conversations: ConversationSummary[] }> {
  return apiRequest<{ conversations: ConversationSummary[] }>('/inbox/conversations', {
    query: { archived: options.archived === undefined ? undefined : String(options.archived) },
  });
}

/**
 * The route also returns `conversation` (see inbox.service.ts's
 * listMessages — it already builds `{ conversation, messages }`); this type
 * previously dropped that field even though it's on the wire. Declaring it
 * here isn't an API change, just a client-side type correction, and lets
 * the conversation header/read-tracking reuse this same request instead of
 * adding a new one.
 */
export function listMessages(
  conversationId: string,
): Promise<{ conversation: ConversationSummary; messages: MessageSummary[] }> {
  return apiRequest<{ conversation: ConversationSummary; messages: MessageSummary[] }>(
    `/inbox/conversations/${conversationId}/messages`,
  );
}

export function sendReply(
  conversationId: string,
  body: string,
  clientRequestId?: string,
): Promise<{ message: MessageSummary }> {
  return apiRequest<{ message: MessageSummary }>(`/inbox/conversations/${conversationId}/reply`, {
    method: 'POST',
    body: { body, clientRequestId },
  });
}

export function archiveConversation(conversationId: string): Promise<{ conversation: ConversationSummary }> {
  return apiRequest(`/inbox/conversations/${conversationId}/archive`, { method: 'POST' });
}

export function restoreConversation(conversationId: string): Promise<{ conversation: ConversationSummary }> {
  return apiRequest(`/inbox/conversations/${conversationId}/restore`, { method: 'POST' });
}
