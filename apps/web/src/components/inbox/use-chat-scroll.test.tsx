import * as React from 'react';
import { describe, expect, it, beforeEach } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { NEAR_BOTTOM_THRESHOLD_PX, useChatScroll } from './use-chat-scroll';

/**
 * The chat scroll contract.
 *
 * jsdom has no layout engine, so the scrolling element is a stand-in whose
 * scrollHeight/clientHeight are defined by the test. That is exactly the
 * surface the hook reads, which lets these assertions be about behaviour —
 * "where does the viewport end up" — rather than about styling.
 */

const VIEWPORT = 500;
const ROW = 100;

/**
 * jsdom has no ResizeObserver. This stand-in lets a test say "the browser
 * has just re-measured" explicitly, which is the only way to exercise the
 * late-layout rules deterministically.
 */
const resizeCallbacks = new Set<ResizeObserverCallback>();

class FakeResizeObserver implements ResizeObserver {
  constructor(private readonly callback: ResizeObserverCallback) {
    resizeCallbacks.add(callback);
  }
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {
    resizeCallbacks.delete(this.callback);
  }
}

/** Fires every live observer, as the browser would after a layout change. */
function fireResize() {
  act(() => {
    for (const callback of resizeCallbacks) callback([], {} as ResizeObserver);
  });
}

/** A container whose geometry follows the number of rendered messages. */
function useFakeContainer(messageCount: number, viewport: number) {
  const ref = React.useRef<HTMLDivElement | null>(null);
  React.useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    Object.defineProperty(node, 'clientHeight', { value: viewport, configurable: true });
    Object.defineProperty(node, 'scrollHeight', { value: messageCount * ROW, configurable: true });
    if (!('scrollToPatched' in node)) {
      Object.defineProperty(node, 'scrollToPatched', { value: true, configurable: true });
      node.scrollTo = ((options: ScrollToOptions) => {
        node.scrollTop = typeof options?.top === 'number' ? options.top : node.scrollTop;
      }) as HTMLElement['scrollTo'];
    }
  }, [messageCount, viewport]);
  return ref;
}

interface HarnessProps {
  conversationId: string;
  messageIds: string[];
  isLoading?: boolean;
  ownPendingMessageId?: string | null;
  /** Shrinks the scrolling viewport, as a window resize or a keyboard does. */
  viewportHeight?: number;
}

function Harness({
  conversationId,
  messageIds,
  isLoading = false,
  ownPendingMessageId = null,
  viewportHeight = VIEWPORT,
}: HarnessProps) {
  const ref = useFakeContainer(messageIds.length, viewportHeight);
  const contentRef = React.useRef<HTMLDivElement | null>(null);
  const scroll = useChatScroll({
    containerRef: ref,
    contentRef,
    conversationId,
    messageIds,
    isLoading,
    ownPendingMessageId,
  });

  return (
    <div>
      <div ref={ref} data-testid="scroller" onScroll={scroll.onScroll}>
        <div ref={contentRef} data-testid="content">
          {messageIds.map((id) => (
            <div key={id}>{id}</div>
          ))}
        </div>
      </div>
      <span data-testid="near-bottom">{String(scroll.isNearBottom)}</span>
      {scroll.hasUnseenBelow ? (
        <button type="button" data-testid="jump" onClick={() => scroll.jumpToLatest('auto')}>
          New messages
        </button>
      ) : null}
      <button type="button" data-testid="capture" onClick={scroll.captureHistoryAnchor}>
        capture
      </button>
      <button type="button" data-testid="media" onClick={scroll.onMediaLoad}>
        media
      </button>
    </div>
  );
}

const ids = (count: number, prefix = 'm') => Array.from({ length: count }, (_, index) => `${prefix}${index}`);

function scroller() {
  return screen.getByTestId('scroller');
}

/** Moves the viewport and fires the scroll handler, as a browser would. */
function scrollTo(top: number) {
  const node = scroller();
  node.scrollTop = top;
  act(() => {
    node.dispatchEvent(new Event('scroll', { bubbles: true }));
  });
}

beforeEach(() => {
  resizeCallbacks.clear();
  globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;
  // jsdom does not implement scrollTo on elements.
  if (!HTMLElement.prototype.scrollTo) {
    HTMLElement.prototype.scrollTo = function scrollToPolyfill(this: HTMLElement, options?: ScrollToOptions) {
      if (options && typeof options.top === 'number') this.scrollTop = options.top;
    } as HTMLElement['scrollTo'];
  }
});

describe('chat scroll', () => {
  it('1. opening a conversation positions the thread at the latest message', () => {
    render(<Harness conversationId="a" messageIds={ids(20)} />);
    // 20 rows * 100px = 2000px of content.
    expect(scroller().scrollTop).toBe(2000);
    expect(screen.getByTestId('near-bottom')).toHaveTextContent('true');
  });

  it('2. switching conversations positions the new thread at its own latest message', () => {
    const view = render(<Harness conversationId="a" messageIds={ids(20)} />);
    scrollTo(0); // read history in conversation A
    expect(scroller().scrollTop).toBe(0);

    view.rerender(<Harness conversationId="b" messageIds={ids(8, 'b')} />);
    // B has its own height and must not inherit A's offset.
    expect(scroller().scrollTop).toBe(800);
  });

  it('3. a new message while the user is near the bottom scrolls to it', () => {
    const view = render(<Harness conversationId="a" messageIds={ids(10)} />);
    scrollTo(1000 - VIEWPORT + 20); // within the threshold of the bottom

    view.rerender(<Harness conversationId="a" messageIds={[...ids(10), 'new']} />);
    expect(scroller().scrollTop).toBe(1100);
    expect(screen.queryByTestId('jump')).not.toBeInTheDocument();
  });

  it('4-5. a new message while reading history does not move the viewport, and offers a jump', () => {
    const view = render(<Harness conversationId="a" messageIds={ids(20)} />);
    scrollTo(300); // deliberately up in the history
    const before = scroller().scrollTop;

    view.rerender(<Harness conversationId="a" messageIds={[...ids(20), 'new']} />);

    expect(scroller().scrollTop).toBe(before);
    expect(screen.getByTestId('jump')).toBeInTheDocument();
  });

  it('6. the jump control returns to the latest message and disappears', async () => {
    const user = userEvent.setup();
    const view = render(<Harness conversationId="a" messageIds={ids(20)} />);
    scrollTo(300);
    view.rerender(<Harness conversationId="a" messageIds={[...ids(20), 'new']} />);

    await user.click(screen.getByTestId('jump'));

    expect(scroller().scrollTop).toBe(2100);
    expect(screen.queryByTestId('jump')).not.toBeInTheDocument();
  });

  it('7. a message this user sent is scrolled to even from up in the history', () => {
    const view = render(<Harness conversationId="a" messageIds={ids(20)} />);
    scrollTo(300);

    // Sending is an intent to rejoin the live conversation.
    view.rerender(
      <Harness conversationId="a" messageIds={[...ids(20), 'mine']} ownPendingMessageId="mine" />,
    );

    expect(scroller().scrollTop).toBe(2100);
    expect(screen.queryByTestId('jump')).not.toBeInTheDocument();
  });

  it('8. loading older messages above keeps the reading position steady', async () => {
    const user = userEvent.setup();
    const view = render(<Harness conversationId="a" messageIds={ids(10)} />);
    scrollTo(400);
    const before = scroller().scrollTop;

    // The component captures the anchor immediately before prepending.
    await user.click(screen.getByTestId('capture'));
    view.rerender(<Harness conversationId="a" messageIds={[...ids(5, 'older'), ...ids(10)]} />);

    // Five rows (500px) were added above, so the same content is on screen.
    expect(scroller().scrollTop).toBe(before + 5 * ROW);
  });

  it('9. media loading does not drag a user who scrolled up', async () => {
    const user = userEvent.setup();
    render(<Harness conversationId="a" messageIds={ids(20)} />);
    scrollTo(200);

    await user.click(screen.getByTestId('media'));

    expect(scroller().scrollTop).toBe(200);
  });

  it('10. media loading during the initial render still leaves the thread at the latest message', async () => {
    const user = userEvent.setup();
    render(<Harness conversationId="a" messageIds={ids(20)} />);
    // An image finishes after the first anchor and grows the content.
    const node = scroller();
    Object.defineProperty(node, 'scrollHeight', { value: 2400, configurable: true });

    await user.click(screen.getByTestId('media'));

    expect(node.scrollTop).toBe(2400);
  });

  it('11. the thread anchors only once the first page has actually loaded', () => {
    const view = render(<Harness conversationId="a" messageIds={[]} isLoading />);
    // Nothing to anchor to yet, and no misleading position.
    expect(scroller().scrollTop).toBe(0);

    view.rerender(<Harness conversationId="a" messageIds={ids(12)} isLoading={false} />);
    expect(scroller().scrollTop).toBe(1200);
  });

  it('12. a shorter viewport re-pins the newest message for a reader at the live end', () => {
    const view = render(<Harness conversationId="a" messageIds={ids(20)} />);
    // Close enough to the newest message to still count as reading live.
    scrollTo(2000 - VIEWPORT - 50);

    // The window is resized (or a phone keyboard opens): the content is
    // unchanged, but 200px less of it is visible, so the newest message
    // would otherwise be left below the fold.
    view.rerender(<Harness conversationId="a" messageIds={ids(20)} viewportHeight={300} />);
    fireResize();

    expect(scroller().scrollTop).toBe(2000);
  });

  it('13. a shorter viewport leaves a user who is reading history where they are', () => {
    const view = render(<Harness conversationId="a" messageIds={ids(20)} />);
    scrollTo(300);

    view.rerender(<Harness conversationId="a" messageIds={ids(20)} viewportHeight={300} />);
    fireResize();

    expect(scroller().scrollTop).toBe(300);
  });

  it('14. a render that shortens the thread re-pins without waiting for an observer', () => {
    const view = render(<Harness conversationId="a" messageIds={ids(20)} />);
    scrollTo(2000 - VIEWPORT - 50);

    // The conversation detail arrives and the header takes a second line.
    // No resize observation is delivered here on purpose: a frame is not
    // guaranteed, but the layout effect is.
    view.rerender(<Harness conversationId="a" messageIds={ids(20)} viewportHeight={420} />);

    expect(scroller().scrollTop).toBe(2000);
  });

  it('treats the documented threshold as "near the bottom"', () => {
    render(<Harness conversationId="a" messageIds={ids(20)} />);
    scrollTo(2000 - VIEWPORT - NEAR_BOTTOM_THRESHOLD_PX + 1);
    expect(screen.getByTestId('near-bottom')).toHaveTextContent('true');

    scrollTo(2000 - VIEWPORT - NEAR_BOTTOM_THRESHOLD_PX - 1);
    expect(screen.getByTestId('near-bottom')).toHaveTextContent('false');
  });
});
