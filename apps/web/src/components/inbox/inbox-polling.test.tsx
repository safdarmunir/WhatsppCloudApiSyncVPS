import * as React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import type { ConversationSummary, MessageSummary } from '@cloudvision/shared';
import { POLL_INTERVAL_MS, useInboxPolling } from './use-inbox-polling';
import { TeamInboxClient } from './team-inbox-client';

/**
 * Live inbox updates.
 *
 * Polling is a read: it must keep the inbox current without disturbing what
 * the person is doing, and without ever being able to send anything.
 */

function conversation(overrides: Partial<ConversationSummary> = {}): ConversationSummary {
  return {
    id: 'c1',
    contactId: 'ct1',
    contactWaId: '15551230000',
    contactDisplayName: 'Ayesha Khan',
    status: 'OPEN',
    unreadCount: 0,
    lastInboundAt: new Date().toISOString(),
    lastMessageAt: new Date().toISOString(),
    customerServiceWindowOpen: true,
    archivedAt: null,
    createdAt: new Date().toISOString(),
    assignedTo: null,
    priority: 'NORMAL',
    tags: [],
    lastMessagePreview: 'Hello',
    ...overrides,
  };
}

function message(id: string, overrides: Partial<MessageSummary> = {}): MessageSummary {
  return {
    id,
    conversationId: 'c1',
    direction: 'INBOUND',
    type: 'TEXT',
    status: 'RECEIVED',
    body: `Message ${id}`,
    caption: null,
    templateName: null,
    metaMessageId: null,
    safeErrorMessage: null,
    sentAt: null,
    deliveredAt: null,
    readAt: null,
    failedAt: null,
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

const page = (conversations: ConversationSummary[]) => ({
  conversations,
  total: conversations.length,
  page: 1,
  pageSize: 30,
  counts: { open: conversations.length, unread: 0, pending: 0, resolved: 0 },
});

/** Drives the whole inbox with a scripted backend. */
function setup(options: { afterMessages?: () => MessageSummary[]; conversations?: ConversationSummary[] } = {}) {
  const calls: string[] = [];
  const spy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push(`${(init?.method ?? 'GET').toUpperCase()} ${url}`);
    const body = (() => {
      if (url.includes('/inbox/tags')) return { tags: [] };
      if (url.includes('/inbox/saved-replies')) return { savedReplies: [] };
      if (url.includes('/notes')) return { notes: [] };
      if (url.includes('/activity')) return { activity: [] };
      if (url.includes('/ai-agent/conversations/')) return { state: { handoverState: 'AI', agentId: null } };
      if (url.includes('/messages?after=')) {
        return { conversation: conversation(), messages: options.afterMessages?.() ?? [], hasMoreBefore: false, oldestMessageId: null };
      }
      if (url.includes('/messages')) {
        return {
          conversation: conversation(),
          messages: [message('m1'), message('m2')],
          hasMoreBefore: false,
          oldestMessageId: 'm1',
        };
      }
      return page(options.conversations ?? [conversation()]);
    })();
    return { ok: true, json: async () => body } as Response;
  });
  vi.stubGlobal('fetch', spy);
  return { spy, calls };
}

function renderInbox() {
  return render(
    <TeamInboxClient initial={page([conversation()])} members={[]} canReply canEditCrm canSendTemplate />,
  );
}

/** Lets pending promises settle inside act(). */
async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
  // jsdom implements neither of these on elements; the chat thread uses both.
  if (!HTMLElement.prototype.scrollTo) {
    HTMLElement.prototype.scrollTo = function scrollToPolyfill(this: HTMLElement, options?: ScrollToOptions) {
      if (options && typeof options.top === 'number') this.scrollTop = options.top;
    } as HTMLElement['scrollTo'];
  }
});

/** Advances one poll interval and lets the resulting promises settle. */
async function tick(times = 1) {
  for (let index = 0; index < times; index += 1) {
    await act(async () => {
      vi.advanceTimersByTime(POLL_INTERVAL_MS);
    });
    await flush();
  }
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('inbox polling', () => {
  it('1. polls on an interval while the page is visible', async () => {
    const ticks: number[] = [];
    function Harness() {
      useInboxPolling({ onPoll: async () => void ticks.push(Date.now()) });
      return null;
    }
    render(<Harness />);

    expect(ticks).toHaveLength(0);
    await tick(3);
    expect(ticks.length).toBeGreaterThanOrEqual(3);
  });

  it('2. a hidden tab does not poll', async () => {
    let hidden = false;
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
    const onPoll = vi.fn().mockResolvedValue(undefined);
    function Harness() {
      useInboxPolling({ onPoll });
      return null;
    }
    render(<Harness />);

    hidden = true;
    await tick(4);
    expect(onPoll).not.toHaveBeenCalled();

    hidden = false;
    await tick(1);
    expect(onPoll).toHaveBeenCalled();
  });

  it('3. becoming visible or regaining focus refreshes immediately', async () => {
    const onPoll = vi.fn().mockResolvedValue(undefined);
    function Harness() {
      useInboxPolling({ onPoll });
      return null;
    }
    render(<Harness />);
    expect(onPoll).not.toHaveBeenCalled();

    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(onPoll).toHaveBeenCalledTimes(1);

    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    expect(onPoll).toHaveBeenCalledTimes(2);
  });

  it('does not overlap requests', async () => {
    let release: (() => void) | null = null;
    const onPoll = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    function Harness() {
      useInboxPolling({ onPoll });
      return null;
    }
    render(<Harness />);

    await tick(3);
    // Three ticks elapsed but the first request never finished.
    expect(onPoll).toHaveBeenCalledTimes(1);

    await act(async () => {
      release?.();
    });
    await tick(1);
    expect(onPoll).toHaveBeenCalledTimes(2);
  });

  it('4-5. a poll keeps the selected conversation and the active filters', async () => {
    const { spy } = setup();
    renderInbox();
    await flush();

    // Open a conversation and switch to the Pending tab.
    await act(async () => {
      screen.getByText('Ayesha Khan').click();
    });
    await flush();
    await act(async () => {
      screen.getByRole('tab', { name: /Pending/ }).click();
    });
    await flush();

    const before = screen.getByTestId('conversation-header').textContent;
    spy.mockClear();

    await tick(1);

    // Still the same open conversation…
    expect(screen.getByTestId('conversation-header').textContent).toBe(before);
    // …and the poll asked for the filtered view, not a reset one.
    const listCalls = spy.mock.calls.map(([url]) => String(url)).filter((url) => url.includes('/inbox/conversations?'));
    expect(listCalls.length).toBeGreaterThan(0);
    expect(listCalls.every((url) => url.includes('view=pending'))).toBe(true);
  });

  it('6-7. new messages append, so the scroll hook decides what happens', async () => {
    let delivered = false;
    setup({
      afterMessages: () => {
        if (delivered) return [];
        delivered = true;
        return [message('m3', { body: 'Just arrived' })];
      },
    });
    renderInbox();
    await flush();

    await act(async () => {
      screen.getByText('Ayesha Khan').click();
    });
    await flush();
    expect(screen.getAllByTestId('message-row')).toHaveLength(2);

    await tick(1);

    // Appended, not replaced: the existing history is still there, which is
    // what lets use-chat-scroll preserve position or auto-scroll.
    await waitFor(() => expect(screen.getAllByTestId('message-row')).toHaveLength(3));
    expect(screen.getByText('Just arrived')).toBeInTheDocument();
  });

  it('asks only for messages newer than the newest one on screen', async () => {
    const { spy } = setup();
    renderInbox();
    await flush();
    await act(async () => {
      screen.getByText('Ayesha Khan').click();
    });
    await flush();
    spy.mockClear();

    await tick(1);

    const messageCalls = spy.mock.calls.map(([url]) => String(url)).filter((url) => url.includes('/messages'));
    expect(messageCalls.length).toBeGreaterThan(0);
    // Never a bare re-fetch of the whole latest page.
    expect(messageCalls.every((url) => url.includes('after=m2'))).toBe(true);
  });

  it('8. a stale response cannot overwrite a newly selected conversation', async () => {
    const second = conversation({ id: 'c2', contactDisplayName: 'Bilal Ahmed' });
    let resolveFirst: ((value: unknown) => void) | null = null;

    const spy = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/inbox/tags')) return { ok: true, json: async () => ({ tags: [] }) } as Response;
      if (url.includes('/inbox/saved-replies')) return { ok: true, json: async () => ({ savedReplies: [] }) } as Response;
      if (url.includes('/notes')) return { ok: true, json: async () => ({ notes: [] }) } as Response;
      if (url.includes('/activity')) return { ok: true, json: async () => ({ activity: [] }) } as Response;
      if (url.includes('/ai-agent/conversations/')) {
        return { ok: true, json: async () => ({ state: { handoverState: 'AI', agentId: null } }) } as Response;
      }
      if (url.includes('/conversations/c1/messages')) {
        // The first conversation's thread is held open deliberately.
        return {
          ok: true,
          json: () => new Promise((resolve) => { resolveFirst = resolve; }),
        } as unknown as Response;
      }
      if (url.includes('/conversations/c2/messages')) {
        return {
          ok: true,
          json: async () => ({
            conversation: second,
            messages: [message('b1', { body: 'Bilal message' })],
            hasMoreBefore: false,
            oldestMessageId: 'b1',
          }),
        } as Response;
      }
      return { ok: true, json: async () => page([conversation(), second]) } as Response;
    });
    vi.stubGlobal('fetch', spy);

    render(<TeamInboxClient initial={page([conversation(), second])} members={[]} canReply canEditCrm canSendTemplate />);
    await flush();

    await act(async () => {
      screen.getByText('Ayesha Khan').click();
    });
    await flush();

    // Switch before the first thread resolves.
    await act(async () => {
      screen.getByText('Bilal Ahmed').click();
    });
    await flush();
    expect(screen.getByTestId('conversation-header')).toHaveTextContent('Bilal Ahmed');

    // The abandoned response now arrives; it must be ignored.
    await act(async () => {
      resolveFirst?.({
        conversation: conversation(),
        messages: [message('m1'), message('m2')],
        hasMoreBefore: false,
        oldestMessageId: 'm1',
      });
    });
    await flush();

    expect(screen.getByTestId('conversation-header')).toHaveTextContent('Bilal Ahmed');
    expect(screen.queryByText('Message m1')).not.toBeInTheDocument();
    expect(screen.getByText('Bilal message')).toBeInTheDocument();
  });

  it('9-10. polling only ever reads — it never sends, and never touches AI or automations', async () => {
    const { spy } = setup();
    renderInbox();
    await flush();
    await act(async () => {
      screen.getByText('Ayesha Khan').click();
    });
    await flush();
    spy.mockClear();

    await tick(4);

    const calls = spy.mock.calls.map(([url, init]) => ({
      url: String(url),
      method: ((init as RequestInit | undefined)?.method ?? 'GET').toUpperCase(),
    }));
    expect(calls.length).toBeGreaterThan(0);
    // Every poll request is a GET…
    expect(calls.every((call) => call.method === 'GET')).toBe(true);
    // …and none of them touches a send, AI or automation endpoint.
    const forbidden = /\/reply|\/image|\/audio|\/messages$|\/take-over|\/resume|\/ai-agent\/(?!conversations)|\/automations/;
    expect(calls.filter((call) => forbidden.test(call.url) && call.method !== 'GET')).toHaveLength(0);
    expect(calls.some((call) => call.url.includes('/reply'))).toBe(false);
  });
});
