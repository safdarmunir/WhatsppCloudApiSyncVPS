import * as React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ConversationSummary, MessageSummary } from '@cloudvision/shared';
import { TeamInboxClient } from './team-inbox-client';
import { applyStatusUpdates, statusWatchIds } from './optimistic-sends';
import {
  STATUS_POLL_FAST_MS,
  STATUS_POLL_FAST_ROUNDS,
  STATUS_POLL_MAX_MS,
  statusPollDelay,
} from './use-message-status-polling';

/**
 * Live ticks: the open thread asks for the current status of its recent
 * outgoing messages, so ✓ → ✓✓ → read moves without a reload — in place,
 * forward only, and only for messages that can still change.
 */

type Status = MessageSummary['status'];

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

const outbound = (id: string, status: Status, overrides: Partial<MessageSummary> = {}) =>
  message(id, { direction: 'OUTBOUND', status, body: `Reply ${id}`, clientRequestId: `00000000-0000-4000-8000-${id.padStart(12, '0')}`, ...overrides });

interface Deferred {
  resolve: (body: unknown) => void;
  body: { body: string; clientRequestId: string };
}

/**
 * A scripted backend. `status` is the server's current status per message
 * id; the test moves it the way Meta's webhooks would.
 */
function setup(thread: MessageSummary[]) {
  const status: Record<string, Status> = Object.fromEntries(thread.map((row) => [row.id, row.status]));
  const statusCalls: string[][] = [];
  const replies: Deferred[] = [];
  let afterQueue: MessageSummary[] = [];
  let persisted = thread;
  const spy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    if (method === 'POST' && url.endsWith('/reply')) {
      return new Promise<Response>((resolve) => {
        replies.push({
          body: JSON.parse(String(init!.body)) as Deferred['body'],
          resolve: (body) => resolve({ ok: true, json: async () => body } as Response),
        });
      });
    }
    const body = (() => {
      if (url.includes('/message-statuses')) {
        const ids = new URL(url, 'http://x').searchParams.get('ids')!.split(',');
        statusCalls.push(ids);
        return {
          statuses: ids
            .filter((id) => status[id])
            .map((id) => ({ id, status: status[id], updatedAt: new Date().toISOString(), clientRequestId: null })),
        };
      }
      if (url.includes('/inbox/tags')) return { tags: [] };
      if (url.includes('/inbox/saved-replies')) return { savedReplies: [] };
      if (url.includes('/notes')) return { notes: [] };
      if (url.includes('/activity')) return { activity: [] };
      if (url.includes('/ai-agent/conversations/')) return { state: { handoverState: 'AI', agentId: null } };
      if (url.includes('/messages?after=')) {
        const out = afterQueue;
        afterQueue = [];
        return { conversation: conversation(), messages: out, hasMoreBefore: false, oldestMessageId: null };
      }
      if (url.includes('/messages')) {
        // A fresh load reflects every status the server now holds.
        const rows = persisted.map((row) => (status[row.id] ? { ...row, status: status[row.id]! } : row));
        return { conversation: conversation(), messages: rows, hasMoreBefore: false, oldestMessageId: null };
      }
      return { conversations: [conversation()], total: 1, page: 1, pageSize: 30, counts: { open: 1, unread: 0, pending: 0, resolved: 0 } };
    })();
    return { ok: true, json: async () => body } as Response;
  });
  vi.stubGlobal('fetch', spy);
  return {
    status,
    statusCalls,
    replies,
    queuePoll: (...rows: MessageSummary[]) => afterQueue.push(...rows),
    persist: (row: MessageSummary) => {
      persisted = [...persisted, row];
      status[row.id] = row.status;
    },
  };
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function advance(ms: number) {
  await act(async () => {
    vi.advanceTimersByTime(ms);
  });
  await flush();
}

async function openInbox(thread: MessageSummary[]) {
  const backend = setup(thread);
  render(<TeamInboxClient initial={{ conversations: [conversation()], total: 1, page: 1, pageSize: 30, counts: { open: 1, unread: 0, pending: 0, resolved: 0 } }} members={[]} canReply canEditCrm canSendTemplate />);
  await flush();
  await act(async () => {
    screen.getByText('Ayesha Khan').click();
  });
  await flush();
  await waitFor(() => expect(screen.getAllByTestId('message-row')).toHaveLength(thread.length));
  return backend;
}

const rowOf = (text: string) => screen.getByText(text).closest('[data-testid="message-row"]') as HTMLElement;
const tickOf = (text: string) =>
  [...rowOf(text).querySelectorAll('[aria-label], [data-testid="send-failed"]')].map(
    (el) => el.getAttribute('aria-label') ?? 'Failed',
  );

let scrollCalls = 0;
let hidden = false;

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  hidden = false;
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
  scrollCalls = 0;
  HTMLElement.prototype.scrollTo = function scrollToSpy() {
    scrollCalls += 1;
  } as HTMLElement['scrollTo'];
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('status polling — pure rules', () => {
  const ranks: Status[] = ['PENDING', 'SENT', 'DELIVERED', 'READ'];

  it('moves a status forward, never back', () => {
    for (const [from, fromIndex] of ranks.map((s, i) => [s, i] as const)) {
      for (const [to, toIndex] of ranks.map((s, i) => [s, i] as const)) {
        const [result] = applyStatusUpdates([outbound('1', from)], [{ id: '1', status: to }]);
        expect(result!.status, `${from} -> ${to}`).toBe(toIndex > fromIndex ? to : from);
      }
    }
  });

  it('touches nothing it was not asked about, and returns the same array when nothing moved', () => {
    const a = outbound('1', 'SENT');
    const b = outbound('2', 'DELIVERED');
    const thread = [a, b];
    const next = applyStatusUpdates(thread, [{ id: '1', status: 'DELIVERED' }]);
    expect(next[1]).toBe(b);
    expect(next[0]).not.toBe(a);
    expect(next[0]).toMatchObject({ id: '1', clientRequestId: a.clientRequestId, body: a.body, status: 'DELIVERED' });
    expect(applyStatusUpdates(next, [{ id: '1', status: 'SENT' }, { id: 'zz', status: 'READ' }])).toBe(next);
  });

  it('watches only recent outgoing messages that can still change, newest first up to the cap', () => {
    const now = Date.now();
    const old = new Date(now - 25 * 60 * 60 * 1000).toISOString();
    const thread = [
      outbound('1', 'SENT', { createdAt: old }),
      message('2'),
      outbound('3', 'READ'),
      outbound('4', 'FAILED'),
      outbound('5', 'PENDING'),
      outbound('6', 'SENT'),
      outbound('7', 'DELIVERED'),
      { ...outbound('8', 'PENDING'), id: 'local:abc' },
    ];
    expect(statusWatchIds(thread, now, 20)).toEqual(['5', '6', '7']);
    expect(statusWatchIds(thread, now, 2)).toEqual(['6', '7']);
  });

  it('checks every 2 s for ~20 s, then backs off to 15 s', () => {
    const delays = Array.from({ length: 14 }, (_, quiet) => statusPollDelay(quiet));
    expect(delays.slice(0, STATUS_POLL_FAST_ROUNDS)).toEqual(Array(STATUS_POLL_FAST_ROUNDS).fill(STATUS_POLL_FAST_MS));
    expect(delays.slice(STATUS_POLL_FAST_ROUNDS)).toEqual([4000, 8000, STATUS_POLL_MAX_MS, STATUS_POLL_MAX_MS]);
  });
});

describe('status polling — inbox', () => {
  it('a sent message goes blank → ✓ → ✓✓ → read without a refresh, in the same bubble', async () => {
    const backend = await openInbox([message('m1')]);
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await user.click(screen.getByLabelText('Message'));
    await user.type(screen.getByLabelText('Message'), 'On its way');
    await user.keyboard('{Enter}');
    const bubble = rowOf('On its way');
    expect(tickOf('On its way')).toEqual([]);

    // The server accepted it but Meta has not confirmed yet: still blank.
    const reply = backend.replies[0]!;
    const saved = outbound('10', 'PENDING', { body: 'On its way', clientRequestId: reply.body.clientRequestId });
    backend.persist(saved);
    await act(async () => reply.resolve({ message: saved }));
    await flush();
    expect(tickOf('On its way')).toEqual([]);
    const scrollsBefore = scrollCalls;

    backend.status['10'] = 'SENT';
    await advance(STATUS_POLL_FAST_MS);
    expect(tickOf('On its way')).toEqual(['Sent']);

    backend.status['10'] = 'DELIVERED';
    await advance(STATUS_POLL_FAST_MS);
    expect(tickOf('On its way')).toEqual(['Delivered']);

    backend.status['10'] = 'READ';
    await advance(STATUS_POLL_FAST_MS);
    expect(tickOf('On its way')).toEqual(['Read']);

    // One bubble throughout, the same DOM node, and nothing scrolled.
    expect(screen.getAllByText('On its way')).toHaveLength(1);
    expect(rowOf('On its way')).toBe(bubble);
    expect(scrollCalls).toBe(scrollsBefore);
  });

  it('two messages in different states move independently', async () => {
    const backend = await openInbox([outbound('1', 'SENT'), outbound('2', 'DELIVERED')]);
    backend.status['1'] = 'DELIVERED';
    backend.status['2'] = 'READ';
    await advance(STATUS_POLL_FAST_MS);
    expect(tickOf('Reply 1')).toEqual(['Delivered']);
    expect(tickOf('Reply 2')).toEqual(['Read']);
  });

  it('a stale answer never rolls a tick back', async () => {
    const backend = await openInbox([outbound('1', 'DELIVERED')]);
    backend.status['1'] = 'SENT';
    await advance(STATUS_POLL_FAST_MS);
    expect(tickOf('Reply 1')).toEqual(['Delivered']);
  });

  it('a READ message stops being asked about, and a thread with nothing to watch makes no requests', async () => {
    const backend = await openInbox([outbound('1', 'SENT'), outbound('2', 'SENT')]);
    backend.status['1'] = 'READ';
    await advance(STATUS_POLL_FAST_MS);
    expect(backend.statusCalls.at(-1)).toEqual(['1', '2']);
    await advance(STATUS_POLL_FAST_MS);
    expect(backend.statusCalls.at(-1)).toEqual(['2']);

    backend.status['2'] = 'READ';
    await advance(STATUS_POLL_FAST_MS);
    const calls = backend.statusCalls.length;
    await advance(60_000);
    expect(backend.statusCalls.length).toBe(calls);
  });

  it('a FAILED or all-inbound thread is never polled', async () => {
    const backend = await openInbox([message('m1'), outbound('1', 'FAILED'), outbound('2', 'READ')]);
    await advance(60_000);
    expect(backend.statusCalls).toEqual([]);
  });

  it('polls every 2 s at first, then backs off while nothing changes: 13 requests in the first minute', async () => {
    const backend = await openInbox([outbound('1', 'DELIVERED')]);
    for (let elapsed = 0; elapsed < 60_000; elapsed += 1000) await advance(1000);
    // 2,4,…,20 s (10), then +4 s, +8 s, +15 s → 24, 32, 47 s.
    expect(backend.statusCalls).toHaveLength(13);

    // A change makes it fast again.
    backend.status['1'] = 'READ';
    await advance(STATUS_POLL_MAX_MS);
    expect(tickOf('Reply 1')).toEqual(['Read']);
  });

  it('pauses while the tab is hidden and checks at once when it is visible again', async () => {
    const backend = await openInbox([outbound('1', 'SENT')]);
    hidden = true;
    await advance(30_000);
    expect(backend.statusCalls).toEqual([]);

    backend.status['1'] = 'DELIVERED';
    hidden = false;
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await flush();
    expect(backend.statusCalls).toHaveLength(1);
    expect(tickOf('Reply 1')).toEqual(['Delivered']);
  });

  it('races with the new-message poll and a late send response stay safe: one bubble, newest status', async () => {
    const backend = await openInbox([message('m1')]);
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await user.click(screen.getByLabelText('Message'));
    await user.type(screen.getByLabelText('Message'), 'Race');
    await user.keyboard('{Enter}');
    const reply = backend.replies[0]!;
    const saved = outbound('20', 'SENT', { body: 'Race', clientRequestId: reply.body.clientRequestId });

    // The new-message poll brings it first; then Meta reports it delivered.
    backend.persist(saved);
    backend.queuePoll(saved);
    await advance(5000);
    backend.status['20'] = 'DELIVERED';
    await advance(STATUS_POLL_FAST_MS);
    expect(tickOf('Race')).toEqual(['Delivered']);

    // The send response arrives last, carrying the older SENT.
    await act(async () => reply.resolve({ message: saved }));
    await flush();
    // …and a repeat of the poll row too.
    backend.queuePoll(saved);
    await advance(5000);
    expect(screen.getAllByText('Race')).toHaveLength(1);
    expect(tickOf('Race')).toEqual(['Delivered']);
  });

  it('a full reload shows the same final status', async () => {
    const backend = await openInbox([outbound('1', 'SENT')]);
    backend.status['1'] = 'READ';
    await advance(STATUS_POLL_FAST_MS);
    expect(tickOf('Reply 1')).toEqual(['Read']);

    // A page reload: a brand-new inbox loads the thread from the server.
    cleanup();
    render(<TeamInboxClient initial={{ conversations: [conversation()], total: 1, page: 1, pageSize: 30, counts: { open: 1, unread: 0, pending: 0, resolved: 0 } }} members={[]} canReply canEditCrm canSendTemplate />);
    await flush();
    await act(async () => {
      screen.getByText('Ayesha Khan').click();
    });
    await flush();
    await waitFor(() => expect(tickOf('Reply 1')).toEqual(['Read']));
    expect(backend.status['1']).toBe('READ');
  });

  it('never shows a clock or "Sending" while a status is PENDING', async () => {
    await openInbox([outbound('1', 'PENDING')]);
    expect(tickOf('Reply 1')).toEqual([]);
    expect(screen.queryByLabelText(/sending/i)).not.toBeInTheDocument();
  });
});
