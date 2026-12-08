import type { ConversationSummary } from '@cloudvision/shared/messaging';
import type { ReadMarkers } from '../hooks/useReadMarkers';

/**
 * Applies this device's local "read" overlay on top of server-reported
 * unread counts — display only, never mutates the underlying query cache's
 * server data. A conversation reads as "read" once its `lastMessageAt` is
 * no newer than the marker recorded when the user last opened it; any
 * message that arrives after that (server bumps `lastMessageAt` forward)
 * makes the marker stale again, so the real unread count reappears.
 */
export function withReadOverlay(
  conversations: ConversationSummary[],
  readMarkers: ReadMarkers,
): ConversationSummary[] {
  let changed = false;
  const result = conversations.map((conversation) => {
    const markedAt = readMarkers[conversation.id];
    const isRead = markedAt !== undefined && (!conversation.lastMessageAt || markedAt >= conversation.lastMessageAt);
    if (isRead && conversation.unreadCount > 0) {
      changed = true;
      return { ...conversation, unreadCount: 0 };
    }
    return conversation;
  });
  return changed ? result : conversations;
}
