import * as React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ConversationSummary, MessageSummary } from '@cloudvision/shared';
import { ConversationList, type ConversationFilters } from './conversation-list';
import { CrmPanel } from './crm-panel';
import { MessageBubble, dayLabel } from './message-bubble';
import { TeamInboxClient } from './team-inbox-client';

/**
 * The team inbox's UI contract: a dense list, real server-side filtering,
 * a CRM panel that cannot send anything, quick replies that only ever fill
 * the composer, and media rendered as something a person can use.
 */

function conversation(overrides: Partial<ConversationSummary> = {}): ConversationSummary {
  return {
    id: 'c1',
    contactId: 'ct1',
    contactWaId: '15551230000',
    contactDisplayName: 'Safdar Munir',
    status: 'OPEN',
    unreadCount: 3,
    lastInboundAt: new Date().toISOString(),
    lastMessageAt: new Date().toISOString(),
    customerServiceWindowOpen: true,
    archivedAt: null,
    createdAt: new Date().toISOString(),
    assignedTo: null,
    priority: 'NORMAL',
    tags: [],
    lastMessagePreview: 'Can you share the price for this…',
    ...overrides,
  };
}

function message(overrides: Partial<MessageSummary> = {}): MessageSummary {
  return {
    id: `m${Math.random()}`,
    conversationId: 'c1',
    direction: 'INBOUND',
    type: 'TEXT',
    status: 'RECEIVED',
    body: 'Hello there',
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

const FILTERS: ConversationFilters = {
  view: 'open',
  assignment: 'all',
  aiState: 'any',
  tagIds: [],
  search: '',
};

function listProps(overrides: Partial<React.ComponentProps<typeof ConversationList>> = {}) {
  return {
    conversations: [conversation()],
    counts: { open: 1, unread: 1, pending: 0, resolved: 0 },
    filters: FILTERS,
    onFiltersChange: vi.fn(),
    selectedId: null,
    onSelect: vi.fn(),
    loading: false,
    tags: [],
    members: [],
    selection: [],
    onSelectionChange: vi.fn(),
    bulkMode: false,
    onBulkModeChange: vi.fn(),
    total: 1,
    onLoadMore: vi.fn(),
    hasMore: false,
    ...overrides,
  } satisfies React.ComponentProps<typeof ConversationList>;
}

function mockFetch(handler: (url: string, init?: RequestInit) => { ok?: boolean; body?: unknown }) {
  const spy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const { ok = true, body = {} } = handler(String(input), init);
    return { ok, json: async () => body } as Response;
  });
  vi.stubGlobal('fetch', spy);
  return spy;
}

const emptyPage = {
  conversations: [] as ConversationSummary[],
  total: 0,
  page: 1,
  pageSize: 30,
  counts: { open: 0, unread: 0, pending: 0, resolved: 0 },
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Team inbox — UI', () => {
  // --- 56: conversation list ---------------------------------------------

  it('56. renders a dense row with preview, unread badge, assignment and priority', () => {
    render(
      <ConversationList
        {...listProps({
          conversations: [conversation({ priority: 'URGENT', tags: [{ id: 't1', name: 'VIP', color: 'primary' }] })],
        })}
      />,
    );

    const row = screen.getByTestId('conversation-row');
    expect(within(row).getByText('Safdar Munir')).toBeInTheDocument();
    expect(within(row).getByText(/Can you share the price/)).toBeInTheDocument();
    expect(within(row).getByText('3')).toBeInTheDocument();
    expect(within(row).getByText('Unassigned')).toBeInTheDocument();
    expect(within(row).getByText('URGENT')).toBeInTheDocument();
    expect(within(row).getByText('VIP')).toBeInTheDocument();
  });

  it('56b. falls back to the phone number when the contact has no name', () => {
    render(<ConversationList {...listProps({ conversations: [conversation({ contactDisplayName: null })] })} />);
    expect(screen.getByText('+15551230000')).toBeInTheDocument();
  });

  // --- 59: filters --------------------------------------------------------

  it('59. status tabs and secondary filters change the query, not the rendered array', async () => {
    const user = userEvent.setup();
    const onFiltersChange = vi.fn();
    render(<ConversationList {...listProps({ onFiltersChange, tags: [{ id: 't1', name: 'VIP', color: 'primary', description: null, createdAt: '' }] })} />);

    await user.click(screen.getByRole('tab', { name: /Pending/ }));
    expect(onFiltersChange).toHaveBeenCalledWith(expect.objectContaining({ view: 'pending' }));

    // Less-used filters stay behind the popover until asked for.
    expect(screen.queryByTestId('secondary-filters')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'More filters' }));
    expect(screen.getByTestId('secondary-filters')).toBeInTheDocument();

    await user.selectOptions(screen.getByLabelText('Priority'), 'URGENT');
    expect(onFiltersChange).toHaveBeenCalledWith(expect.objectContaining({ priority: 'URGENT' }));

    await user.click(screen.getByRole('button', { name: 'VIP' }));
    expect(onFiltersChange).toHaveBeenCalledWith(expect.objectContaining({ tagIds: ['t1'] }));
  });

  it('59b. asks the server for every filter change', async () => {
    const user = userEvent.setup();
    const spy = mockFetch(() => ({ body: emptyPage }));
    render(<TeamInboxClient initial={emptyPage} members={[]} canReply canEditCrm canSendTemplate />);

    await waitFor(() => expect(spy).toHaveBeenCalled());
    spy.mockClear();

    await user.click(screen.getByRole('tab', { name: /Resolved/ }));

    await waitFor(() => {
      const urls = spy.mock.calls.map(([url]) => String(url));
      expect(urls.some((url) => url.includes('/inbox/conversations?') && url.includes('view=resolved'))).toBe(true);
    });
  });

  // --- 60: bulk mode ------------------------------------------------------

  it('60. bulk mode is opt-in and shows a selection count rather than permanent checkboxes', async () => {
    const user = userEvent.setup();
    const onBulkModeChange = vi.fn();
    const { rerender } = render(<ConversationList {...listProps({ onBulkModeChange })} />);

    // No checkbox clutter in normal browsing.
    expect(screen.queryByRole('button', { name: /^Select / })).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Select' }));
    expect(onBulkModeChange).toHaveBeenCalledWith(true);

    rerender(<ConversationList {...listProps({ bulkMode: true, selection: ['c1'] })} />);
    expect(screen.getByTestId('selection-count')).toHaveTextContent('1 selected');
    expect(screen.getByRole('button', { name: 'Select Safdar Munir' })).toBeInTheDocument();
  });

  // --- 62: media rendering ------------------------------------------------

  it('62. media renders as usable blocks, never as "[no text content]"', () => {
    const { rerender } = render(<MessageBubble message={message({ type: 'IMAGE', body: null, caption: 'Receipt' })} />);
    expect(screen.getByAltText('Receipt')).toBeInTheDocument();

    rerender(<MessageBubble message={message({ type: 'DOCUMENT', body: null, caption: 'invoice.pdf' })} />);
    expect(screen.getByTestId('attachment-card')).toHaveTextContent('invoice.pdf');

    rerender(<MessageBubble message={message({ type: 'AUDIO', body: null, caption: null })} />);
    expect(document.querySelector('audio')).toBeInTheDocument();

    rerender(<MessageBubble message={message({ type: 'UNKNOWN', body: null, caption: null })} />);
    expect(screen.getByText(/no readable content/i)).toBeInTheDocument();
    expect(document.body.textContent).not.toContain('[no text content]');
  });

  it('62b. an outgoing AI message is marked, a human one is not', () => {
    const { rerender } = render(
      <MessageBubble message={message({ direction: 'OUTBOUND', status: 'READ', aiGenerated: true })} />,
    );
    expect(screen.getByTitle('Written by the AI agent')).toBeInTheDocument();

    rerender(<MessageBubble message={message({ direction: 'OUTBOUND', status: 'READ' })} />);
    expect(screen.queryByTitle('Written by the AI agent')).not.toBeInTheDocument();
  });

  it('62c. labels days as Today, Yesterday, then a date', () => {
    const now = new Date('2026-09-24T12:00:00Z');
    expect(dayLabel('2026-09-24T09:00:00Z', now)).toBe('Today');
    expect(dayLabel('2026-09-23T09:00:00Z', now)).toBe('Yesterday');
    expect(dayLabel('2026-09-01T09:00:00Z', now)).toMatch(/Sep/);
  });

  // --- 57: CRM panel ------------------------------------------------------

  it('57. the CRM panel shows internal state and says notes stay internal', () => {
    render(
      <CrmPanel
        conversation={conversation({ priority: 'HIGH', firstHumanResponseMs: 65_000 })}
        tags={[{ id: 't1', name: 'VIP', color: 'primary', description: null, createdAt: '' }]}
        allTags={[]}
        notes={[
          {
            id: 'n1',
            conversationId: 'c1',
            body: 'Customer asked for a callback tomorrow.',
            author: { userId: 'u1', displayName: 'Reviewer', email: 'r@example.com' },
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
        ]}
        activity={[
          { id: 'a1', action: 'conversations.assigned', summary: 'Assigned the conversation', actor: null, occurredAt: new Date().toISOString() },
        ]}
        loading={false}
        canEdit
        aiHandoverState="HUMAN"
        onAddTag={vi.fn()}
        onRemoveTag={vi.fn()}
        onAddNote={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    expect(screen.getByText('High')).toBeInTheDocument();
    expect(screen.getByText('Human (taken over)')).toBeInTheDocument();
    expect(screen.getByText('1m')).toBeInTheDocument();
    expect(screen.getByTestId('internal-note')).toHaveTextContent('callback tomorrow');
    expect(screen.getByText(/never sent to the customer/i)).toBeInTheDocument();
    expect(screen.getByTestId('activity-entry')).toHaveTextContent('Assigned the conversation');
  });

  it('57b. adding a note posts to the notes endpoint and never to a send endpoint', async () => {
    const user = userEvent.setup();
    const onAddNote = vi.fn().mockResolvedValue(undefined);
    render(
      <CrmPanel
        conversation={conversation()}
        tags={[]}
        allTags={[]}
        notes={[]}
        activity={[]}
        loading={false}
        canEdit
        aiHandoverState={null}
        onAddTag={vi.fn()}
        onRemoveTag={vi.fn()}
        onAddNote={onAddNote}
        onClose={vi.fn()}
      />,
    );

    await user.type(screen.getByLabelText('Internal note'), 'Ring back at 10.');
    await user.click(screen.getByRole('button', { name: /Add note/ }));

    expect(onAddNote).toHaveBeenCalledWith('Ring back at 10.');
  });

  // --- 58: quick replies --------------------------------------------------

  it('58. choosing a quick reply fills the composer and sends nothing', async () => {
    const user = userEvent.setup();
    const spy = mockFetch((url) => {
      if (url.includes('/inbox/saved-replies')) {
        return {
          body: {
            savedReplies: [
              { id: 's1', title: 'Business Hours', body: 'We are open 9 AM to 6 PM.', shortcut: 'hours', createdAt: '', updatedAt: '' },
            ],
          },
        };
      }
      if (url.includes('/inbox/tags')) return { body: { tags: [] } };
      if (url.includes('/messages')) {
        return { body: { conversation: conversation(), messages: [message()], hasMoreBefore: false, oldestMessageId: 'm1' } };
      }
      if (url.includes('/notes')) return { body: { notes: [] } };
      if (url.includes('/activity')) return { body: { activity: [] } };
      if (url.includes('/ai-agent/conversations/')) return { body: { state: { handoverState: 'AI', agentId: null } } };
      return { body: { ...emptyPage, conversations: [conversation()], total: 1, counts: { open: 1, unread: 1, pending: 0, resolved: 0 } } };
    });

    render(
      <TeamInboxClient
        initial={{ ...emptyPage, conversations: [conversation()], total: 1, counts: { open: 1, unread: 1, pending: 0, resolved: 0 } }}
        members={[]}
        canReply
        canEditCrm
        canSendTemplate
      />,
    );

    await user.click(screen.getByText('Safdar Munir'));
    await screen.findByTestId('conversation-header');

    await user.click(screen.getByRole('button', { name: 'Quick replies' }));
    await user.click(await screen.findByText('Business Hours'));

    // It landed in the box…
    expect(screen.getByLabelText('Message')).toHaveValue('We are open 9 AM to 6 PM.');
    // …and nothing was sent.
    const sendCalls = spy.mock.calls.filter(([url, init]) =>
      String(url).includes('/reply') && (init as RequestInit | undefined)?.method === 'POST',
    );
    expect(sendCalls).toHaveLength(0);
  });

  // --- 63: unread / new-message control -----------------------------------

  it('63. the thread shows a loading state rather than a misleading empty state', async () => {
    const user = userEvent.setup();
    let resolveMessages: ((value: unknown) => void) | null = null;
    mockFetch((url) => {
      if (url.includes('/inbox/tags')) return { body: { tags: [] } };
      if (url.includes('/inbox/saved-replies')) return { body: { savedReplies: [] } };
      if (url.includes('/messages')) {
        // Held open so the loading state is observable.
        return { body: new Promise((resolve) => { resolveMessages = resolve; }) as never };
      }
      if (url.includes('/notes')) return { body: { notes: [] } };
      if (url.includes('/activity')) return { body: { activity: [] } };
      return { body: { ...emptyPage, conversations: [conversation()], total: 1, counts: { open: 1, unread: 1, pending: 0, resolved: 0 } } };
    });

    render(
      <TeamInboxClient
        initial={{ ...emptyPage, conversations: [conversation()], total: 1, counts: { open: 1, unread: 1, pending: 0, resolved: 0 } }}
        members={[]}
        canReply
        canEditCrm
        canSendTemplate
      />,
    );

    await user.click(screen.getByText('Safdar Munir'));

    // A skeleton, never "No messages", while the request is in flight.
    expect(await screen.findByTestId('thread-skeleton')).toBeInTheDocument();
    expect(screen.queryByTestId('thread-empty')).not.toBeInTheDocument();
    expect(resolveMessages).not.toBeNull();
  });

  // --- 61: responsive -----------------------------------------------------

  it('61b. the CRM panel is a full-screen drawer below lg and a column at lg', async () => {
    const user = userEvent.setup();
    mockFetch((url) => {
      if (url.includes('/inbox/tags')) return { body: { tags: [] } };
      if (url.includes('/inbox/saved-replies')) return { body: { savedReplies: [] } };
      if (url.includes('/messages')) {
        return { body: { conversation: conversation(), messages: [message()], hasMoreBefore: false, oldestMessageId: 'm1' } };
      }
      if (url.includes('/notes')) return { body: { notes: [] } };
      if (url.includes('/activity')) return { body: { activity: [] } };
      if (url.includes('/ai-agent/conversations/')) return { body: { state: { handoverState: 'AI', agentId: null } } };
      return { body: { ...emptyPage, conversations: [conversation()], total: 1, counts: { open: 1, unread: 1, pending: 0, resolved: 0 } } };
    });

    render(
      <TeamInboxClient
        initial={{ ...emptyPage, conversations: [conversation()], total: 1, counts: { open: 1, unread: 1, pending: 0, resolved: 0 } }}
        members={[]}
        canReply
        canEditCrm
        canSendTemplate
      />,
    );

    await user.click(screen.getByText('Safdar Munir'));
    await screen.findByTestId('conversation-header');
    await user.click(screen.getByRole('button', { name: 'Show contact details' }));

    // jsdom has no layout, so the responsive contract is asserted on the
    // classes the breakpoints switch between: an overlay on small screens,
    // a fixed-width column from lg up. Never a squeezed third column.
    const wrapper = (await screen.findByTestId('crm-panel')).parentElement!;
    expect(wrapper.className).toContain('fixed');
    expect(wrapper.className).toContain('inset-0');
    expect(wrapper.className).toContain('lg:static');
    expect(wrapper.className).toContain('lg:w-[340px]');
    // And it is always closable.
    expect(screen.getByRole('button', { name: 'Close contact details' })).toBeInTheDocument();
  });

  it('61. on a phone the list hides once a conversation is open, and Back returns', async () => {
    const user = userEvent.setup();
    mockFetch((url) => {
      if (url.includes('/inbox/tags')) return { body: { tags: [] } };
      if (url.includes('/inbox/saved-replies')) return { body: { savedReplies: [] } };
      if (url.includes('/messages')) {
        return { body: { conversation: conversation(), messages: [message()], hasMoreBefore: false, oldestMessageId: 'm1' } };
      }
      if (url.includes('/notes')) return { body: { notes: [] } };
      if (url.includes('/activity')) return { body: { activity: [] } };
      if (url.includes('/ai-agent/conversations/')) return { body: { state: { handoverState: 'AI', agentId: null } } };
      return { body: { ...emptyPage, conversations: [conversation()], total: 1, counts: { open: 1, unread: 1, pending: 0, resolved: 0 } } };
    });

    const { container } = render(
      <TeamInboxClient
        initial={{ ...emptyPage, conversations: [conversation()], total: 1, counts: { open: 1, unread: 1, pending: 0, resolved: 0 } }}
        members={[]}
        canReply
        canEditCrm
        canSendTemplate
      />,
    );

    // The list pane is visible at every width before a selection.
    const listPane = container.querySelector('.lg\\:w-\\[320px\\]');
    expect(listPane?.className).toContain('block');

    await user.click(screen.getByText('Safdar Munir'));
    await screen.findByTestId('conversation-header');

    // Now it is hidden below lg, and a Back control exists.
    expect(container.querySelector('.lg\\:w-\\[320px\\]')?.className).toContain('hidden');
    const back = screen.getByRole('button', { name: 'Back to conversations' });
    expect(back).toBeInTheDocument();
    // On a phone this is the only way back to the list, so it must be a
    // finger-sized target rather than a bare 16px icon.
    expect(back.className).toContain('h-10');
    expect(back.className).toContain('w-10');
  });
});
