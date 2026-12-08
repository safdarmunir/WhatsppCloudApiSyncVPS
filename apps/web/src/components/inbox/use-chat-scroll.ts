'use client';

import * as React from 'react';

/**
 * How close to the bottom still counts as "reading the live conversation".
 * Generous enough to survive a half-scrolled bubble, tight enough that a
 * user who has deliberately gone up is never dragged back.
 */
export const NEAR_BOTTOM_THRESHOLD_PX = 150;

export interface ChatScrollState {
  /** True while the viewport is at (or close to) the newest message. */
  isNearBottom: boolean;
  /** True when messages arrived that the user has not scrolled down to see. */
  hasUnseenBelow: boolean;
  /** Scrolls to the newest message and clears the unseen flag. */
  jumpToLatest: (behavior?: ScrollBehavior) => void;
  /** Call immediately before prepending older history. */
  captureHistoryAnchor: () => void;
  /** Handlers to spread onto the scrolling element. */
  onScroll: () => void;
  /** Attach to media inside a bubble so a late layout shift stays anchored. */
  onMediaLoad: () => void;
}

export interface UseChatScrollOptions {
  containerRef: React.RefObject<HTMLElement | null>;
  /**
   * The element wrapping the messages. Its height is watched so late layout
   * — a web font swapping in, an image decoding, a bubble rewrapping — can
   * re-pin the view instead of leaving the newest message half off-screen.
   */
  contentRef?: React.RefObject<HTMLElement | null>;
  /** Changing this is what "opened a different conversation" means. */
  conversationId: string | null;
  /** Ids in render order. Growth at the end is new, growth at the start is history. */
  messageIds: readonly string[];
  /** True while the newest page is still loading, so anchoring waits for it. */
  isLoading: boolean;
  /** Id of the message this user just sent, if any. */
  ownPendingMessageId?: string | null;
}

/**
 * Keeps a chat thread positioned the way a person expects.
 *
 * The rules, in priority order:
 *
 *  1. **Opening a conversation lands on the newest message.** Not the top of
 *     the history — the part of the conversation that is actually current.
 *     This is done in a layout effect, after the DOM for the first page
 *     exists but before the browser paints, so there is no visible jump.
 *  2. **Late-loading media must not break that.** An image that arrives after
 *     layout changes the bubble's height; while the initial anchor is still
 *     in force (or the user is at the bottom) the position is re-pinned.
 *  3. **A user reading history is left alone.** Once they scroll up, new
 *     messages never yank them back; a "jump to latest" affordance appears
 *     instead.
 *  4. **Sending is an intent to return.** Your own outgoing message always
 *     scrolls into view, even if you had drifted up.
 *  5. **Loading older history preserves the reading position.** The scroll
 *     offset is restored relative to the content that was already there, so
 *     the message under the eye stays under the eye.
 *
 * Only the thread element scrolls — the page itself never moves.
 */
export function useChatScroll({
  containerRef,
  contentRef,
  conversationId,
  messageIds,
  isLoading,
  ownPendingMessageId = null,
}: UseChatScrollOptions): ChatScrollState {
  const [isNearBottom, setIsNearBottom] = React.useState(true);
  const [hasUnseenBelow, setHasUnseenBelow] = React.useState(false);

  // Mutable bookkeeping that must not trigger re-renders.
  const needsInitialAnchor = React.useRef(true);
  const previousIds = React.useRef<readonly string[]>([]);
  const previousConversation = React.useRef<string | null>(null);
  const historyAnchor = React.useRef<{ scrollHeight: number; scrollTop: number } | null>(null);
  const nearBottomRef = React.useRef(true);
  const lastContainerHeight = React.useRef<number | null>(null);

  const scrollToBottom = React.useCallback(
    (behavior: ScrollBehavior = 'auto') => {
      const container = containerRef.current;
      if (!container) return;
      container.scrollTo({ top: container.scrollHeight, behavior });
      nearBottomRef.current = true;
      setIsNearBottom(true);
      setHasUnseenBelow(false);
    },
    [containerRef],
  );

  // A different conversation is a fresh thread: never inherit the previous
  // one's offset, always start at its own latest message.
  if (previousConversation.current !== conversationId) {
    previousConversation.current = conversationId;
    needsInitialAnchor.current = true;
    previousIds.current = [];
    historyAnchor.current = null;
    nearBottomRef.current = true;
  }

  React.useLayoutEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const previous = previousIds.current;
    const next = messageIds;

    // --- older history was prepended: hold the reading position ----------
    if (historyAnchor.current && next.length > previous.length && next[0] !== previous[0]) {
      const { scrollHeight, scrollTop } = historyAnchor.current;
      historyAnchor.current = null;
      // Everything added above the viewport shifts content down by exactly
      // the height difference; adding it back leaves the same pixels on screen.
      container.scrollTop = container.scrollHeight - scrollHeight + scrollTop;
      previousIds.current = next;
      return;
    }

    // --- first paint of this conversation --------------------------------
    if (needsInitialAnchor.current) {
      // Wait until the page has actually arrived; anchoring an empty or
      // skeleton thread would position against the wrong height.
      if (isLoading || next.length === 0) {
        previousIds.current = next;
        return;
      }
      needsInitialAnchor.current = false;
      previousIds.current = next;
      container.scrollTop = container.scrollHeight;
      nearBottomRef.current = true;
      setIsNearBottom(true);
      setHasUnseenBelow(false);
      return;
    }

    // --- messages appended at the end -------------------------------------
    if (next.length > previous.length && next[next.length - 1] !== previous[previous.length - 1]) {
      const appended = next.slice(previous.length);
      const isOwn = ownPendingMessageId !== null && appended.includes(ownPendingMessageId);
      previousIds.current = next;

      if (isOwn || nearBottomRef.current) {
        // Smooth here: the user is already looking at the live end of the
        // thread, so the motion reads as the message arriving.
        scrollToBottom('smooth');
      } else {
        setHasUnseenBelow(true);
      }
      return;
    }

    previousIds.current = next;
  }, [containerRef, messageIds, isLoading, ownPendingMessageId, scrollToBottom]);

  /**
   * The same correction, but for the common case that does not need an
   * observer at all: a render that makes the thread shorter.
   *
   * Conversation details arrive after the messages do, and the header grows
   * a line for the tags — at some widths by enough to push the newest
   * message under the composer. Because that is a React render, a layout
   * effect sees it synchronously, before paint and without waiting for a
   * frame, which an observer callback cannot promise.
   */
  React.useLayoutEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const height = container.clientHeight;
    const previous = lastContainerHeight.current;
    lastContainerHeight.current = height;
    if (previous === null || height >= previous) return;
    if (needsInitialAnchor.current || nearBottomRef.current) {
      container.scrollTop = container.scrollHeight;
    }
  });

  /**
   * Late layout changes, from either direction:
   *
   *  - the **content** getting taller — fonts swapping in, an image
   *    decoding, a bubble rewrapping;
   *  - the **viewport** getting shorter — the window resized, a phone's
   *    keyboard opening, the header reflowing onto a second line.
   *
   * Both leave the newest message sitting below the fold even though the
   * reader never scrolled, and the second is invisible to a content-only
   * observer: the content height does not change at all, the distance to
   * the bottom simply grows by however much the container lost.
   *
   * Re-pinning only while the user is at the live end is what keeps this
   * safe — someone reading history is never pulled anywhere, because
   * `nearBottomRef` is false for them.
   */
  React.useEffect(() => {
    const container = containerRef.current;
    const content = contentRef?.current;
    if (!container || typeof ResizeObserver === 'undefined') return;

    let lastContentHeight = content ? content.getBoundingClientRect().height : 0;
    let lastContainerHeight = container.clientHeight;

    const observer = new ResizeObserver(() => {
      const contentHeight = content ? content.getBoundingClientRect().height : lastContentHeight;
      const containerHeight = container.clientHeight;
      const contentGrew = contentHeight > lastContentHeight;
      // A shorter viewport pushes the newest message down out of sight just
      // as surely as taller content does; a taller one only ever reveals
      // more, so it needs no correction.
      const containerShrank = containerHeight < lastContainerHeight;
      lastContentHeight = contentHeight;
      lastContainerHeight = containerHeight;

      if (!contentGrew && !containerShrank) return;
      if (needsInitialAnchor.current || nearBottomRef.current) {
        container.scrollTop = container.scrollHeight;
      }
    });

    if (content) observer.observe(content);
    observer.observe(container);
    return () => observer.disconnect();
  }, [containerRef, contentRef, conversationId]);

  const onScroll = React.useCallback(() => {
    const container = containerRef.current;
    if (!container) return;
    const distance = container.scrollHeight - container.scrollTop - container.clientHeight;
    const near = distance <= NEAR_BOTTOM_THRESHOLD_PX;
    nearBottomRef.current = near;
    setIsNearBottom(near);
    // Reaching the bottom is itself an acknowledgement.
    if (near) setHasUnseenBelow(false);
  }, [containerRef]);

  /**
   * A bubble changed height after its media loaded. Re-pin only when the
   * user is still at the live end — never while they are reading history.
   */
  const onMediaLoad = React.useCallback(() => {
    if (needsInitialAnchor.current || nearBottomRef.current) {
      const container = containerRef.current;
      if (container) container.scrollTop = container.scrollHeight;
    }
  }, [containerRef]);

  const captureHistoryAnchor = React.useCallback(() => {
    const container = containerRef.current;
    if (!container) return;
    historyAnchor.current = { scrollHeight: container.scrollHeight, scrollTop: container.scrollTop };
  }, [containerRef]);

  const jumpToLatest = React.useCallback(
    (behavior: ScrollBehavior = 'smooth') => scrollToBottom(behavior),
    [scrollToBottom],
  );

  return { isNearBottom, hasUnseenBelow, jumpToLatest, captureHistoryAnchor, onScroll, onMediaLoad };
}
