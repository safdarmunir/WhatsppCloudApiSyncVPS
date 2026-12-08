import * as React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ConversationSummary, MessageSummary } from '@cloudvision/shared';
import { POLL_INTERVAL_MS } from './use-inbox-polling';
import { TeamInboxClient } from './team-inbox-client';
import {
  buildThreadItems,
  mergeServerMessages,
  settledSends,
  threadKey,
  type PendingSend,
} from './optimistic-sends';

/**
 * Optimistic text sending: the bubble is on screen before the network is
 * involved, and it becomes the persisted message — exactly once, in place —
 * whichever of the send response and the next poll gets there first.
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
    clientRequestId: null,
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

interface Deferred {
  resolve: (value: { ok: boolean; body: unknown }) => void;
  body: { body: string; clientRequestId: string };
  url: string;
}

/**
 * A scripted backend where every POST /reply waits until the test answers
 * it, and polls return whatever the test has queued.
 */
function setup(options: { conversations?: ConversationSummary[] } = {}) {
  const replies: Deferred[] = [];
  const persisted: Record<string, MessageSummary[]> = {
    c1: [message('m1'), message('m2')],
    c2: [message('n1', { conversationId: 'c2', body: 'Other chat' })],
  };
  let afterQueue: MessageSummary[] = [];
  const conversations = options.conversations ?? [conversation()];
  const spy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    if (method === 'POST' && url.endsWith('/reply')) {
      return new Promise<Response>((resolve) => {
        replies.push({
          url,
          body: JSON.parse(String(init!.body)) as Deferred['body'],
          resolve: ({ ok, body }) => resolve({ ok, json: async () => body } as Response),
        });
      });
    }
    const body = (() => {
      if (url.includes('/inbox/tags')) return { tags: [] };
      if (url.includes('/inbox/saved-replies')) return { savedReplies: [] };
      if (url.includes('/notes')) return { notes: [] };
      if (url.includes('/activity')) return { activity: [] };
      if (url.includes('/ai-agent/conversations/')) return { state: { handoverState: 'AI', agentId: null } };
      const conversationId = /conversations\/(c\d)\/messages/.exec(url)?.[1] ?? 'c1';
      const convo = conversations.find((row) => row.id === conversationId) ?? conversation();
      if (url.includes('/messages?after=')) {
        const out = afterQueue.filter((row) => row.conversationId === conversationId);
        afterQueue = afterQueue.filter((row) => row.conversationId !== conversationId);
        return { conversation: convo, messages: out, hasMoreBefore: false, oldestMessageId: null };
      }
      if (url.includes('/messages')) {
        return { conversation: convo, messages: persisted[conversationId] ?? [], hasMoreBefore: false, oldestMessageId: null };
      }
      return page(conversations);
    })();
    return { ok: true, json: async () => body } as Response;
  });
  vi.stubGlobal('fetch', spy);
  return {
    spy,
    replies,
    persisted,
    /** Queue messages for the next `?after=` poll. */
    queuePoll: (...rows: MessageSummary[]) => {
      afterQueue.push(...rows);
    },
  };
}

/** What the server would persist for a reply request. */
function persistedFor(reply: Deferred, overrides: Partial<MessageSummary> = {}): MessageSummary {
  return message(`db-${reply.body.clientRequestId.slice(0, 8)}`, {
    direction: 'OUTBOUND',
    status: 'SENT',
    body: reply.body.body,
    clientRequestId: reply.body.clientRequestId,
    sentAt: new Date().toISOString(),
    ...overrides,
  });
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function tick() {
  await act(async () => {
    vi.advanceTimersByTime(POLL_INTERVAL_MS);
  });
  await flush();
}

let scrollCalls: ScrollToOptions[] = [];

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
  scrollCalls = [];
  HTMLElement.prototype.scrollTo = function scrollToSpy(this: HTMLElement, options?: ScrollToOptions | number) {
    if (options && typeof options === 'object') {
      scrollCalls.push(options);
      if (typeof options.top === 'number') this.scrollTop = options.top;
    }
  } as HTMLElement['scrollTo'];
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function openInbox(conversations?: ConversationSummary[]) {
  const backend = setup({ conversations });
  render(
    <TeamInboxClient initial={page(conversations ?? [conversation()])} members={[]} canReply canEditCrm canSendTemplate />,
  );
  await flush();
  await act(async () => {
    screen.getByText('Ayesha Khan').click();
  });
  await flush();
  await waitFor(() => expect(screen.getAllByTestId('message-row')).toHaveLength(2));
  return backend;
}

const composer = () => screen.getByLabelText('Message') as HTMLTextAreaElement;

async function typeAndSend(text: string) {
  const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
  await user.click(composer());
  await user.type(composer(), text);
  await user.keyboard('{Enter}');
  return user;
}

const outgoingRows = () => screen.getAllByTestId('bubble-out').map((bubble) => bubble.textContent);

/**
 * A send in flight must look already sent: no clock, no "Sending…", no
 * dimmed bubble and no spinner on the Send button.
 */
function expectNoWaitingState() {
  expect(screen.queryByLabelText(/sending/i)).not.toBeInTheDocument();
  expect(screen.queryByText(/sending/i)).not.toBeInTheDocument();
  for (const bubble of screen.getAllByTestId('bubble-out')) {
    expect(bubble.className).not.toMatch(/opacity|animate/);
    expect(bubble.closest('[data-send-state]')?.className ?? '').not.toMatch(/opacity|animate/);
  }
  expect(screen.getByRole('button', { name: 'Send' }).querySelector('.animate-spin')).toBeNull();
}

describe('optimistic sending — pure reconciliation', () => {
  const send = (overrides: Partial<PendingSend> = {}): PendingSend => ({
    clientRequestId: 'aaaaaaaa-0000-4000-8000-000000000001',
    conversationId: 'c1',
    body: 'Hi',
    state: 'sending',
    error: null,
    createdAt: new Date().toISOString(),
    server: null,
    ...overrides,
  });

  it('an optimistic bubble and its persisted message share one render key', () => {
    const pending = send();
    const [optimistic] = buildThreadItems([], [pending], 'c1');
    const [persisted] = buildThreadItems(
      [message('db1', { direction: 'OUTBOUND', status: 'SENT', clientRequestId: pending.clientRequestId })],
      [pending],
      'c1',
    );
    expect(optimistic!.key).toBe(persisted!.key);
    expect(optimistic!.pending).toEqual({ state: 'sending', error: null });
    expect(persisted!.pending).toBeNull();
    expect(threadKey({ id: 'x', clientRequestId: null })).toBe('x');
  });

  it('never renders a send twice, and never matches on text', () => {
    const pending = send();
    const sameText = message('other', { direction: 'OUTBOUND', status: 'SENT', body: 'Hi', clientRequestId: 'bbbbbbbb-0000-4000-8000-000000000002' });
    const items = buildThreadItems([sameText], [pending], 'c1');
    // A different send that happens to say the same thing is not "ours".
    expect(items).toHaveLength(2);
    const reconciled = buildThreadItems(
      [sameText, message('db1', { direction: 'OUTBOUND', status: 'SENT', clientRequestId: pending.clientRequestId })],
      [pending],
      'c1',
    );
    expect(reconciled).toHaveLength(2);
    expect(settledSends([pending], reconciled.map((item) => item.message), 'c1')).toEqual([]);
  });

  it('11. a later copy advances status; an older copy never rolls it back', () => {
    const sent = message('db1', { direction: 'OUTBOUND', status: 'SENT' });
    const delivered = { ...sent, status: 'DELIVERED' as const };
    expect(mergeServerMessages([sent], [delivered])[0]!.status).toBe('DELIVERED');
    expect(mergeServerMessages([delivered], [sent])[0]!.status).toBe('DELIVERED');
    expect(mergeServerMessages([delivered], [{ ...sent, status: 'READ' }])[0]!.status).toBe('READ');
  });

  it('14. a send only ever renders in its own conversation', () => {
    expect(buildThreadItems([], [send({ conversationId: 'c2' })], 'c1')).toEqual([]);
  });
});

describe('optimistic sending — inbox', () => {
  it('1-2, 12. the bubble appears, the box clears and the thread scrolls before the API answers', async () => {
    const backend = await openInbox();
    await typeAndSend('Price is 185,000');

    // The request is still in flight…
    expect(backend.replies).toHaveLength(1);
    // …yet the bubble is already there, looking sent, and the composer is empty.
    expect(outgoingRows()).toEqual([expect.stringContaining('Price is 185,000')]);
    expectNoWaitingState();
    expect(composer().value).toBe('');
    expect(document.activeElement).toBe(composer());
    expect(scrollCalls.some((call) => call.behavior === 'smooth')).toBe(true);

    // The request carries a client request id and the text, nothing else.
    expect(backend.replies[0]!.body).toEqual({ body: 'Price is 185,000', clientRequestId: expect.stringMatching(/^[0-9a-f-]{36}$/) });
  });

  it('the composer is ready for the next message while the first is still in flight', async () => {
    const backend = await openInbox();
    const user = await typeAndSend('First');
    await user.type(composer(), 'Second');
    expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled();
    await user.keyboard('{Enter}');

    // Both are in flight, both are on screen, neither shows a waiting state.
    expect(backend.replies).toHaveLength(2);
    expect(backend.replies[0]!.body.clientRequestId).not.toBe(backend.replies[1]!.body.clientRequestId);
    expect(outgoingRows()).toEqual([expect.stringContaining('First'), expect.stringContaining('Second')]);
    expectNoWaitingState();
  });

  it('the bubble looks the same in flight as once confirmed — only the ✓ appears', async () => {
    const backend = await openInbox();
    await typeAndSend('Same look');
    const inFlight = screen.getByTestId('bubble-out');
    const inFlightClass = inFlight.className;

    const reply = backend.replies[0]!;
    await act(async () => reply.resolve({ ok: true, body: { message: persistedFor(reply) } }));
    await flush();
    // Same DOM node, same styling: nothing flickers or re-mounts.
    expect(screen.getByTestId('bubble-out')).toBe(inFlight);
    expect(inFlight.className).toBe(inFlightClass);
    expect(screen.getByLabelText('Sent')).toBeInTheDocument();
  });

  it('a persisted copy still PENDING at Meta shows no waiting state either', async () => {
    const backend = await openInbox();
    await typeAndSend('Queued at Meta');
    const reply = backend.replies[0]!;
    await act(async () => reply.resolve({ ok: true, body: { message: persistedFor(reply, { status: 'PENDING', sentAt: null }) } }));
    await flush();
    expect(outgoingRows()).toHaveLength(1);
    expectNoWaitingState();
    expect(screen.queryByLabelText('Sent')).not.toBeInTheDocument();
  });

  it('3, 6, 13. response first, then poll: one bubble, real status, no scroll jump', async () => {
    const backend = await openInbox();
    await typeAndSend('Hello!');
    const reply = backend.replies[0]!;
    const saved = persistedFor(reply);
    const scrollsBefore = scrollCalls.length;

    await act(async () => reply.resolve({ ok: true, body: { message: saved } }));
    await flush();
    expect(outgoingRows()).toHaveLength(1);
    expectNoWaitingState();
    expect(screen.getByLabelText('Sent')).toBeInTheDocument();

    // The next poll delivers the same row again: still one bubble.
    backend.queuePoll(saved);
    await tick();
    expect(outgoingRows()).toHaveLength(1);
    expect(screen.getAllByTestId('message-row')).toHaveLength(3);
    // Reconciliation replaced the bubble in place — nothing scrolled.
    expect(scrollCalls.length).toBe(scrollsBefore);
  });

  it('4-5. poll first, then response: reconciled by the poll, never duplicated by the response', async () => {
    const backend = await openInbox();
    await typeAndSend('Race me');
    const reply = backend.replies[0]!;
    const saved = persistedFor(reply);

    backend.queuePoll(saved);
    await tick();
    expect(outgoingRows()).toHaveLength(1);
    expectNoWaitingState();

    await act(async () => reply.resolve({ ok: true, body: { message: saved } }));
    await flush();
    expect(outgoingRows()).toHaveLength(1);
    expect(screen.getAllByTestId('message-row')).toHaveLength(3);
  });

  it('11. a poll carrying a newer status replaces the optimistic state, and a late response cannot roll it back', async () => {
    const backend = await openInbox();
    await typeAndSend('Status please');
    const reply = backend.replies[0]!;
    backend.queuePoll(persistedFor(reply, { status: 'DELIVERED', deliveredAt: new Date().toISOString() }));
    await tick();
    expect(screen.getByLabelText('Delivered')).toBeInTheDocument();

    await act(async () => reply.resolve({ ok: true, body: { message: persistedFor(reply) } }));
    await flush();
    expect(screen.getByLabelText('Delivered')).toBeInTheDocument();
    expect(screen.queryByLabelText('Sent')).not.toBeInTheDocument();
  });

  it('7-8. a failed send stays visible with Retry, and Retry reuses the same bubble and request id', async () => {
    const backend = await openInbox();
    await typeAndSend('Will this work?');
    const first = backend.replies[0]!;

    await act(async () => first.resolve({ ok: false, body: { message: 'Network hiccup.' } }));
    await flush();
    expect(outgoingRows()).toEqual([expect.stringContaining('Will this work?')]);
    const failed = screen.getByTestId('send-failed');
    expect(within(failed).getByText('Failed to send')).toBeInTheDocument();
    expect(within(failed).getByText('Failed to send').closest('[title]')).toHaveAttribute('title', 'Network hiccup.');
    // The text lives in the bubble, not back in the composer.
    expect(composer().value).toBe('');

    await act(async () => within(failed).getByRole('button', { name: 'Retry' }).click());
    await flush();
    expect(backend.replies).toHaveLength(2);
    // Same idempotency key: a first attempt that did land is replayed, not re-sent.
    expect(backend.replies[1]!.body).toEqual(first.body);
    expect(outgoingRows()).toHaveLength(1);
    // Retrying clears the failure; the bubble goes back to looking sent.
    expect(screen.queryByTestId('send-failed')).not.toBeInTheDocument();
    expectNoWaitingState();

    await act(async () => backend.replies[1]!.resolve({ ok: true, body: { message: persistedFor(backend.replies[1]!) } }));
    await flush();
    expect(outgoingRows()).toHaveLength(1);
    expect(screen.getByLabelText('Sent')).toBeInTheDocument();
    expect(screen.queryByTestId('send-failed')).not.toBeInTheDocument();
  });

  it('a message the server persisted as FAILED stays in history; Retry sends it again as a new message', async () => {
    const backend = await openInbox();
    await typeAndSend('Rejected text');
    const first = backend.replies[0]!;
    // Meta rejected it: the row exists as FAILED (a poll brings it) and the request errored.
    backend.queuePoll(persistedFor(first, { status: 'FAILED', safeErrorMessage: 'Recipient is not on WhatsApp.' }));
    await act(async () => first.resolve({ ok: false, body: { message: 'Recipient is not on WhatsApp.' } }));
    await tick();
    expect(outgoingRows()).toHaveLength(1);

    await act(async () => within(screen.getByTestId('send-failed')).getByRole('button', { name: 'Retry' }).click());
    await flush();
    expect(backend.replies).toHaveLength(2);
    expect(backend.replies[1]!.body.body).toBe('Rejected text');
    // A new send: a replay of the same key would only return the old failure.
    expect(backend.replies[1]!.body.clientRequestId).not.toBe(first.body.clientRequestId);
    expect(outgoingRows()).toHaveLength(2);
  });

  it('9. a double Enter or a double click sends once', async () => {
    const backend = await openInbox();
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await user.click(composer());
    await user.type(composer(), 'Only once');
    await user.keyboard('{Enter}{Enter}');
    await user.click(screen.getByRole('button', { name: 'Send' }));
    expect(backend.replies).toHaveLength(1);
    expect(outgoingRows()).toHaveLength(1);
  });

  it('Shift+Enter still makes a new line instead of sending', async () => {
    const backend = await openInbox();
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await user.click(composer());
    await user.type(composer(), 'Line one');
    await user.keyboard('{Shift>}{Enter}{/Shift}');
    await user.type(composer(), 'Line two');
    expect(composer().value).toBe('Line one\nLine two');
    expect(backend.replies).toHaveLength(0);
  });

  it('14. switching conversation while a send is in flight keeps it in its own conversation', async () => {
    const other = conversation({ id: 'c2', contactDisplayName: 'Bilal Ahmed' });
    const backend = await openInbox([conversation(), other]);
    await typeAndSend('For Ayesha only');
    const reply = backend.replies[0]!;
    expect(reply.url).toContain('/conversations/c1/reply');

    await act(async () => screen.getByText('Bilal Ahmed').click());
    await flush();
    await waitFor(() => expect(screen.getByText('Other chat')).toBeInTheDocument());
    const saved = persistedFor(reply);
    backend.persisted.c1!.push(saved);
    await act(async () => reply.resolve({ ok: true, body: { message: saved } }));
    await flush();
    // Nothing leaked into the conversation on screen.
    expect(screen.queryByText('For Ayesha only')).not.toBeInTheDocument();
    expect(screen.queryAllByTestId('bubble-out')).toHaveLength(0);

    await act(async () => screen.getByText('Ayesha Khan').click());
    await flush();
    await waitFor(() => expect(screen.getAllByText('For Ayesha only')).toHaveLength(1));
  });

  it('a send that fails while the user is on another conversation is waiting, failed, when they return', async () => {
    const other = conversation({ id: 'c2', contactDisplayName: 'Bilal Ahmed' });
    const backend = await openInbox([conversation(), other]);
    await typeAndSend('Lost signal');
    await act(async () => screen.getByText('Bilal Ahmed').click());
    await flush();
    await act(async () => backend.replies[0]!.resolve({ ok: false, body: { message: 'Offline.' } }));
    await flush();
    expect(screen.queryByText('Lost signal')).not.toBeInTheDocument();

    await act(async () => screen.getByText('Ayesha Khan').click());
    await flush();
    await waitFor(() => expect(screen.getByText('Lost signal')).toBeInTheDocument());
    expect(screen.getByTestId('send-failed')).toBeInTheDocument();
  });
});
