import type { MessageSummary } from '@cloudvision/shared/messaging';

/**
 * Tracks which message ids this conversation screen has already rendered,
 * so MessageBubble only plays its entrance animation for genuinely new
 * messages — not every time FlatList virtualizes an old row back into view.
 * See [conversationId].tsx for how this is threaded into render (it has to
 * be computed there, synchronously during render, per that file's comment).
 */
export interface MessageAnimationState {
  /** Reference to the exact `messageList` array this state was computed against — used to detect "did the data actually change". */
  processedMessageList: MessageSummary[];
  seenMessageIds: Set<string>;
  /** Ids that should animate in on this render — empty except for the one render where an id first appears. */
  newMessageIds: Set<string>;
  /** False only before the very first real batch has been processed. */
  initialized: boolean;
}

export function createInitialMessageAnimationState(): MessageAnimationState {
  return { processedMessageList: [], seenMessageIds: new Set(), newMessageIds: new Set(), initialized: false };
}

/**
 * The very first batch (a conversation's existing history) is marked seen
 * without being flagged `new` — nothing should animate just because the
 * screen was opened. Anything that shows up in a later call (poll,
 * optimistic send, retry, a genuinely new inbound message) is flagged new
 * exactly once, then never again.
 */
export function computeMessageAnimationState(
  previous: MessageAnimationState,
  messageList: MessageSummary[],
): MessageAnimationState {
  const seenMessageIds = new Set(previous.seenMessageIds);
  const newMessageIds = new Set<string>();
  for (const message of messageList) {
    if (!seenMessageIds.has(message.id)) {
      seenMessageIds.add(message.id);
      if (previous.initialized) newMessageIds.add(message.id);
    }
  }
  return { processedMessageList: messageList, seenMessageIds, newMessageIds, initialized: true };
}
