'use client';

import * as React from 'react';
import { MessageSquare } from 'lucide-react';
import { Alert, Button, cn } from '@cloudvision/ui';
import type { ConversationSummary, MessageSummary } from '@cloudvision/shared';
import {
  CONVERSATION_PAGE_SIZE,
  MESSAGE_STATUS_POLL_MAX_IDS,
  type MessageStatusUpdate,
  type ContactTagView,
  type ConversationActivityView,
  type ConversationPriority,
  type ConversationWorkflowStatus,
  type InternalNoteView,
  type SavedReplyView,
} from '@cloudvision/shared/team-inbox';
import { ChatThread } from './chat-thread';
import { ConversationList, type ConversationFilters, type TeamMemberOption } from './conversation-list';
import { CrmPanel } from './crm-panel';
import { NewMessageDialog } from './new-message-dialog';
import {
  applyStatusUpdates,
  buildThreadItems,
  mergeServerMessages,
  newClientRequestId,
  settledSends,
  statusWatchIds,
  threadKey,
  type PendingSend,
  type ThreadItem,
} from './optimistic-sends';
import { useInboxPolling } from './use-inbox-polling';
import { useMessageStatusPolling } from './use-message-status-polling';

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(`/api/backend${path}`, {
    ...init,
    headers: init.body ? { 'content-type': 'application/json', ...(init.headers ?? {}) } : init.headers,
  });
  const json = (await res.json().catch(() => null)) as (T & { message?: string }) | null;
  if (!res.ok) throw new Error(json?.message ?? 'Request failed.');
  return json as T;
}

interface ConversationPage {
  conversations: ConversationSummary[];
  total: number;
  page: number;
  pageSize: number;
  counts: { open: number; unread: number; pending: number; resolved: number };
}

interface MessagePage {
  conversation: ConversationSummary;
  messages: MessageSummary[];
  hasMoreBefore: boolean;
  oldestMessageId: string | null;
}

export interface TeamInboxClientProps {
  initial: ConversationPage;
  members: TeamMemberOption[];
  canReply: boolean;
  canEditCrm: boolean;
  canSendTemplate: boolean;
}

const DEFAULT_FILTERS: ConversationFilters = {
  view: 'open',
  assignment: 'all',
  aiState: 'any',
  tagIds: [],
  search: '',
};

/**
 * The team inbox.
 *
 * A full-height three-pane workspace: conversations, the thread, and an
 * optional CRM panel. Each pane scrolls independently and the page itself
 * does not scroll, so the composer stays put while history moves.
 *
 * On phones the same panes become one flow — list, then thread — because
 * three columns at 390px would be unusable.
 */
export function TeamInboxClient({
  initial,
  members,
  canReply,
  canEditCrm,
  canSendTemplate,
}: TeamInboxClientProps) {
  const [newMessageOpen, setNewMessageOpen] = React.useState(false);
  const [page, setPage] = React.useState<ConversationPage>(initial);
  const [filters, setFilters] = React.useState<ConversationFilters>(DEFAULT_FILTERS);
  const [listLoading, setListLoading] = React.useState(false);
  const [selectedId, setSelectedId] = React.useState<string | null>(null);
  const [thread, setThread] = React.useState<MessagePage | null>(null);
  const [threadLoading, setThreadLoading] = React.useState(false);
  const [loadingOlder, setLoadingOlder] = React.useState(false);
  const [ownPendingMessageId, setOwnPendingMessageId] = React.useState<string | null>(null);
  /**
   * Text sends not yet confirmed by the server, across all conversations —
   * a send keeps its own conversation even if the user switches away.
   */
  const [sends, setSends] = React.useState<PendingSend[]>([]);
  const [error, setError] = React.useState<string | null>(null);

  const [crmOpen, setCrmOpen] = React.useState(false);
  const [tags, setTags] = React.useState<ContactTagView[]>([]);
  const [savedReplies, setSavedReplies] = React.useState<SavedReplyView[]>([]);
  const [notes, setNotes] = React.useState<InternalNoteView[]>([]);
  const [activity, setActivity] = React.useState<ConversationActivityView[]>([]);
  const [crmLoading, setCrmLoading] = React.useState(false);
  const [aiState, setAiState] = React.useState<'AI' | 'HUMAN' | 'PAUSED' | null>(null);

  const [bulkMode, setBulkMode] = React.useState(false);
  const [selection, setSelection] = React.useState<string[]>([]);

  /**
   * Bumped on every conversation switch. A response that comes back carrying
   * an older value is from a conversation the user has already left, so it is
   * dropped instead of overwriting what is on screen.
   */
  const threadGeneration = React.useRef(0);
  const selectedIdRef = React.useRef<string | null>(null);
  const newestMessageIdRef = React.useRef<string | null>(null);

  // Workspace-level reference data, loaded once.
  React.useEffect(() => {
    void (async () => {
      try {
        const [tagResult, replyResult] = await Promise.all([
          call<{ tags: ContactTagView[] }>('/inbox/tags'),
          call<{ savedReplies: SavedReplyView[] }>('/inbox/saved-replies'),
        ]);
        setTags(tagResult.tags);
        setSavedReplies(replyResult.savedReplies);
      } catch {
        // Reference data is a convenience; the inbox still works without it.
      }
    })();
  }, []);

  const queryString = React.useCallback(
    (overrides: Partial<ConversationFilters> & { page?: number } = {}) => {
      const merged = { ...filters, ...overrides };
      const params = new URLSearchParams();
      params.set('view', merged.view);
      params.set('assignment', merged.assignment);
      params.set('aiState', merged.aiState);
      if (merged.assignedToUserId) params.set('assignedToUserId', merged.assignedToUserId);
      if (merged.priority) params.set('priority', merged.priority);
      if (merged.search.trim()) params.set('search', merged.search.trim());
      for (const tagId of merged.tagIds) params.append('tagIds', tagId);
      params.set('page', String(overrides.page ?? 1));
      params.set('pageSize', String(CONVERSATION_PAGE_SIZE));
      return params.toString();
    },
    [filters],
  );

  // Every filter change is a fresh server-side query; nothing is filtered in
  // the browser.
  React.useEffect(() => {
    let cancelled = false;
    setListLoading(true);
    const handle = setTimeout(() => {
      void (async () => {
        try {
          const result = await call<ConversationPage>(`/inbox/conversations?${queryString()}`);
          if (!cancelled) setPage(result);
        } catch (cause) {
          if (!cancelled) setError(cause instanceof Error ? cause.message : 'Conversations could not be loaded.');
        } finally {
          if (!cancelled) setListLoading(false);
        }
      })();
      // Debounced so typing in search does not issue a request per keystroke.
    }, filters.search ? 250 : 0);
    return () => {
      cancelled = true;
      clearTimeout(handle);
    };
  }, [queryString, filters.search]);

  const loadThread = React.useCallback(async (conversationId: string) => {
    const generation = ++threadGeneration.current;
    setThreadLoading(true);
    setThread(null);
    try {
      const result = await call<MessagePage>(`/inbox/conversations/${conversationId}/messages`);
      if (generation !== threadGeneration.current) return;
      setThread(result);
    } catch (cause) {
      if (generation === threadGeneration.current) {
        setError(cause instanceof Error ? cause.message : 'That conversation could not be opened.');
      }
    } finally {
      if (generation === threadGeneration.current) setThreadLoading(false);
    }
  }, []);

  const loadCrm = React.useCallback(async (conversationId: string) => {
    setCrmLoading(true);
    try {
      const [noteResult, activityResult, stateResult] = await Promise.all([
        call<{ notes: InternalNoteView[] }>(`/inbox/conversations/${conversationId}/notes`),
        call<{ activity: ConversationActivityView[] }>(`/inbox/conversations/${conversationId}/activity`),
        call<{ state: { handoverState: 'AI' | 'HUMAN' | 'PAUSED'; agentId: string | null } }>(
          `/ai-agent/conversations/${conversationId}`,
        ).catch(() => null),
      ]);
      setNotes(noteResult.notes);
      setActivity(activityResult.activity);
      setAiState(stateResult?.state.agentId ? stateResult.state.handoverState : null);
    } catch {
      setNotes([]);
      setActivity([]);
    } finally {
      setCrmLoading(false);
    }
  }, []);

  React.useEffect(() => {
    selectedIdRef.current = selectedId;
  }, [selectedId]);
  React.useEffect(() => {
    const messages = thread?.messages;
    newestMessageIdRef.current = messages && messages.length > 0 ? messages[messages.length - 1]!.id : null;
  }, [thread]);

  const select = React.useCallback(
    (conversationId: string) => {
      setSelectedId(conversationId);
      void loadThread(conversationId);
      void loadCrm(conversationId);
    },
    [loadThread, loadCrm],
  );

  /**
   * One tick: refresh the visible list, and ask the open conversation only
   * for what has arrived since its newest message.
   *
   * Nothing here replaces the thread wholesale, so a user reading history
   * keeps both their loaded history and their scroll position; appending is
   * what lets use-chat-scroll decide between auto-scrolling and offering
   * "New messages".
   */
  const poll = React.useCallback(async () => {
    const listPromise = call<ConversationPage>(`/inbox/conversations?${queryString()}`)
      .then((result) => setPage(result))
      .catch(() => undefined);

    const conversationId = selectedIdRef.current;
    const newestId = newestMessageIdRef.current;
    if (conversationId && newestId) {
      const generation = threadGeneration.current;
      try {
        const since = await call<MessagePage>(
          `/inbox/conversations/${conversationId}/messages?after=${newestId}`,
        );
        // Dropped if the user has switched conversations in the meantime.
        if (generation === threadGeneration.current && since.messages.length > 0) {
          setThread((current) => {
            if (!current) return current;
            const messages = mergeServerMessages(current.messages, since.messages);
            return messages === current.messages ? current : { ...current, messages };
          });
        }
      } catch {
        // Ignored; the next tick retries.
      }
    }
    await listPromise;
  }, [queryString]);

  useInboxPolling({ onPoll: poll });

  /**
   * Ticks. The poll above only brings new messages; this keeps the status of
   * the recent outgoing ones already on screen moving (✓ → ✓✓ → read)
   * without reloading the thread.
   */
  const statusWatch = React.useMemo(
    () => (thread ? statusWatchIds(thread.messages, Date.now(), MESSAGE_STATUS_POLL_MAX_IDS) : []),
    [thread],
  );
  const fetchStatuses = React.useCallback(async (conversationId: string, ids: readonly string[]) => {
    const result = await call<{ statuses: MessageStatusUpdate[] }>(
      `/inbox/conversations/${conversationId}/message-statuses?ids=${ids.join(',')}`,
    );
    return result.statuses;
  }, []);
  const applyStatuses = React.useCallback((conversationId: string, statuses: MessageStatusUpdate[]) => {
    setThread((current) => {
      if (!current || current.conversation.id !== conversationId) return current;
      const messages = applyStatusUpdates(current.messages, statuses);
      return messages === current.messages ? current : { ...current, messages };
    });
  }, []);
  useMessageStatusPolling({
    conversationId: thread?.conversation.id ?? null,
    ids: statusWatch,
    fetchStatuses,
    onStatuses: applyStatuses,
  });

  const selected = thread?.conversation ?? page.conversations.find((row) => row.id === selectedId) ?? null;
  const threadItems = React.useMemo(
    () => (thread ? buildThreadItems(thread.messages, sends, thread.conversation.id) : []),
    [thread, sends],
  );
  const selectedTags = React.useMemo(() => {
    const row = page.conversations.find((entry) => entry.id === selectedId);
    const assigned = row?.tags ?? [];
    return assigned
      .map((tag) => tags.find((definition) => definition.id === tag.id) ?? { ...tag, description: null, createdAt: '' })
      .filter(Boolean) as ContactTagView[];
  }, [page.conversations, selectedId, tags]);

  const refreshRow = React.useCallback(async () => {
    try {
      const result = await call<ConversationPage>(`/inbox/conversations?${queryString()}`);
      setPage(result);
    } catch {
      // A stale row is harmless; the next poll or filter change fixes it.
    }
  }, [queryString]);

  // A send is forgotten as soon as its persisted copy is in the loaded
  // thread — whether the send response or a poll delivered it.
  React.useEffect(() => {
    if (!thread) return;
    setSends((current) => settledSends(current, thread.messages, thread.conversation.id));
  }, [thread]);

  /** Folds a persisted message into the open thread, if it belongs there. */
  const applyServerMessage = React.useCallback((conversationId: string, message: MessageSummary) => {
    setThread((current) => {
      if (!current || current.conversation.id !== conversationId) return current;
      const messages = mergeServerMessages(current.messages, [message]);
      return messages === current.messages ? current : { ...current, messages };
    });
  }, []);

  /**
   * Runs one send in the background. The request carries the send's
   * clientRequestId, so a retry — or a response lost in transit — can never
   * reach the customer twice: the server replays the original instead.
   */
  const deliver = React.useCallback(
    async (pending: PendingSend) => {
      try {
        const result = await call<{ message: MessageSummary }>(
          `/inbox/conversations/${pending.conversationId}/reply`,
          { method: 'POST', body: JSON.stringify({ body: pending.body, clientRequestId: pending.clientRequestId }) },
        );
        setSends((current) =>
          current.map((send) =>
            send.clientRequestId === pending.clientRequestId ? { ...send, server: result.message, error: null } : send,
          ),
        );
        applyServerMessage(pending.conversationId, result.message);
        void refreshRow();
      } catch (cause) {
        setSends((current) =>
          current.map((send) =>
            send.clientRequestId === pending.clientRequestId
              ? { ...send, state: 'failed', error: cause instanceof Error ? cause.message : 'Failed to send.' }
              : send,
          ),
        );
      }
    },
    [applyServerMessage, refreshRow],
  );

  /**
   * Sending returns immediately: the bubble appears, the composer clears and
   * the thread scrolls to it before the request has even left the browser.
   */
  function send(body: string) {
    const conversationId = selectedId;
    if (!conversationId) return;
    const pending: PendingSend = {
      clientRequestId: newClientRequestId(),
      conversationId,
      body,
      state: 'sending',
      error: null,
      createdAt: new Date().toISOString(),
      server: null,
    };
    setSends((current) => [...current, pending]);
    setOwnPendingMessageId(threadKey(pending));
    void deliver(pending);
  }

  /**
   * Retry, from a failed bubble.
   *
   * A send that failed before the server confirmed anything is re-sent with
   * the SAME clientRequestId, in the same bubble: if the first attempt did
   * reach the server after all, it is replayed rather than sent again.
   *
   * A message the server persisted as FAILED (Meta rejected it) is a real
   * record and stays in the history; retrying it is a new send of the same
   * text, with a new id, at the bottom of the thread.
   */
  function retry(item: ThreadItem) {
    const local = sends.find((entry) => entry.clientRequestId === item.message.clientRequestId && !entry.server);
    if (local) {
      if (local.state === 'sending') return;
      const again: PendingSend = { ...local, state: 'sending', error: null };
      setSends((current) => current.map((entry) => (entry.clientRequestId === local.clientRequestId ? again : entry)));
      void deliver(again);
      return;
    }
    if (item.message.body) send(item.message.body);
  }

  /**
   * Image and audio go through their own existing endpoints, which already
   * enforce the mime allow-list, size caps and outbound quota. Nothing about
   * attachments is re-implemented here.
   */
  async function sendAttachment(file: File, kind: 'image' | 'audio', caption: string) {
    if (!selectedId) return;
    const form = new FormData();
    form.append('file', file);
    if (kind === 'image' && caption.trim()) form.append('caption', caption.trim());
    const res = await fetch(`/api/backend/inbox/conversations/${selectedId}/${kind}`, {
      method: 'POST',
      body: form,
    });
    const json = (await res.json().catch(() => null)) as { message?: MessageSummary; message_?: string } | null;
    if (!res.ok) throw new Error((json as { message?: string } | null)?.message ?? 'That file could not be sent.');
    if (json?.message) {
      setOwnPendingMessageId(threadKey(json.message));
      applyServerMessage(selectedId, json.message);
    }
    void refreshRow();
  }

  async function loadOlder() {
    if (!thread || !selectedId || !thread.oldestMessageId) return;
    setLoadingOlder(true);
    try {
      const older = await call<MessagePage>(
        `/inbox/conversations/${selectedId}/messages?before=${thread.oldestMessageId}`,
      );
      setThread((current) =>
        current
          ? {
              ...current,
              messages: [...older.messages, ...current.messages],
              hasMoreBefore: older.hasMoreBefore,
              oldestMessageId: older.oldestMessageId ?? current.oldestMessageId,
            }
          : current,
      );
    } finally {
      setLoadingOlder(false);
    }
  }

  const mutate = async (path: string, init: RequestInit, after?: () => void) => {
    try {
      await call(path, init);
      after?.();
      void refreshRow();
      if (selectedId) void loadCrm(selectedId);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'That change could not be saved.');
    }
  };

  return (
    <div className="flex h-full min-h-0 w-full flex-col" data-testid="team-inbox">
      {error ? (
        <Alert className="m-2 py-2 text-xs">
          {error}
          <button type="button" onClick={() => setError(null)} className="ml-2 underline">
            Dismiss
          </button>
        </Alert>
      ) : null}

      {bulkMode && selection.length > 0 ? (
        <BulkActions
          count={selection.length}
          members={members}
          tags={tags}
          onRun={async (body) => {
            await mutate('/inbox/bulk', {
              method: 'POST',
              body: JSON.stringify({ ...body, conversationIds: selection }),
            });
            setSelection([]);
            setBulkMode(false);
          }}
        />
      ) : null}

      {newMessageOpen ? (
        <NewMessageDialog
          canSendTemplate={canSendTemplate}
          canSendFreeform={canReply}
          onClose={() => setNewMessageOpen(false)}
          onSent={(conversationId) => {
            setNewMessageOpen(false);
            void refreshRow();
            select(conversationId);
          }}
        />
      ) : null}

      <div className="flex min-h-0 flex-1">
        {/* Conversation list: full width on phones until one is opened. */}
        <div
          className={cn(
            'min-h-0 w-full shrink-0 lg:w-[320px]',
            selectedId ? 'hidden lg:block' : 'block',
          )}
        >
          <ConversationList
            conversations={page.conversations}
            counts={page.counts}
            filters={filters}
            onFiltersChange={(next) => {
              setFilters(next);
              setSelection([]);
            }}
            selectedId={selectedId}
            onSelect={select}
            loading={listLoading}
            tags={tags}
            members={members}
            selection={selection}
            onSelectionChange={setSelection}
            bulkMode={bulkMode}
            onBulkModeChange={setBulkMode}
            total={page.total}
            hasMore={page.conversations.length < page.total}
            onNewMessage={canReply || canSendTemplate ? () => setNewMessageOpen(true) : undefined}
            onLoadMore={() => {
              void (async () => {
                const next = await call<ConversationPage>(`/inbox/conversations?${queryString({ page: page.page + 1 })}`);
                setPage((current) => ({
                  ...next,
                  conversations: [...current.conversations, ...next.conversations],
                }));
              })();
            }}
          />
        </div>

        {/* Thread */}
        <div className={cn('min-h-0 min-w-0 flex-1', selectedId ? 'flex' : 'hidden lg:flex')}>
          {selected ? (
            <ChatThread
              conversation={selected}
              items={threadItems}
              onRetry={retry}
              loading={threadLoading}
              hasMoreBefore={thread?.hasMoreBefore ?? false}
              loadingOlder={loadingOlder}
              onLoadOlder={() => void loadOlder()}
              ownPendingMessageId={ownPendingMessageId}
              onSend={send}
              onSendAttachment={sendAttachment}
              archived={Boolean(selected.archivedAt)}
              onArchive={() =>
                void mutate(
                  `/inbox/conversations/${selectedId}/${selected.archivedAt ? 'restore' : 'archive'}`,
                  { method: 'POST' },
                  () => setSelectedId(null),
                )
              }
              canReply={canReply}
              savedReplies={savedReplies}
              members={members}
              aiHandoverState={aiState}
              crmOpen={crmOpen}
              onToggleCrm={() => setCrmOpen((open) => !open)}
              onBack={() => setSelectedId(null)}
              onTakeOver={() =>
                void mutate(`/ai-agent/conversations/${selectedId}/take-over`, { method: 'POST' }, () =>
                  setAiState('HUMAN'),
                )
              }
              onResumeAi={() =>
                void mutate(`/ai-agent/conversations/${selectedId}/resume`, { method: 'POST' }, () => setAiState('AI'))
              }
              onStatusChange={(status: ConversationWorkflowStatus) =>
                void mutate(`/inbox/conversations/${selectedId}/status`, {
                  method: 'POST',
                  body: JSON.stringify({ status }),
                })
              }
              onPriorityChange={(priority: ConversationPriority) =>
                void mutate(`/inbox/conversations/${selectedId}/priority`, {
                  method: 'POST',
                  body: JSON.stringify({ priority }),
                })
              }
              onAssign={(userId) =>
                void mutate(
                  userId
                    ? `/inbox/conversations/${selectedId}/assign`
                    : `/inbox/conversations/${selectedId}/unassign`,
                  userId
                    ? { method: 'POST', body: JSON.stringify({ assigneeUserId: userId }) }
                    : { method: 'POST' },
                )
              }
            />
          ) : (
            /* Not an EmptyState card: this is the resting state of a
               workspace pane, so it stays flat rather than drawing a dashed
               box in the middle of a large empty area. */
            <div className="flex flex-1 flex-col items-center justify-center gap-2 bg-muted/20 p-6 text-center">
              <MessageSquare className="h-7 w-7 text-muted-foreground/50" aria-hidden />
              <p className="text-sm font-medium text-foreground">Select a conversation</p>
              <p className="max-w-xs text-xs text-muted-foreground">
                Pick a conversation on the left to read the thread and reply.
              </p>
            </div>
          )}
        </div>

        {/* CRM panel */}
        {crmOpen && selected ? (
          <div className="fixed inset-0 z-30 bg-background lg:static lg:z-auto lg:w-[340px] lg:shrink-0">
            <CrmPanel
              conversation={selected}
              tags={selectedTags}
              allTags={tags}
              notes={notes}
              activity={activity}
              loading={crmLoading}
              canEdit={canEditCrm}
              aiHandoverState={aiState}
              onClose={() => setCrmOpen(false)}
              onAddTag={(tagId) =>
                void mutate(`/inbox/conversations/${selectedId}/tags`, {
                  method: 'POST',
                  body: JSON.stringify({ tagId }),
                })
              }
              onRemoveTag={(tagId) =>
                void mutate(`/inbox/conversations/${selectedId}/tags/${tagId}`, { method: 'DELETE' })
              }
              onAddNote={async (body) => {
                await mutate(`/inbox/conversations/${selectedId}/notes`, {
                  method: 'POST',
                  body: JSON.stringify({ body }),
                });
              }}
            />
          </div>
        ) : null}
      </div>
    </div>
  );
}

function BulkActions({
  count,
  members,
  tags,
  onRun,
}: {
  count: number;
  members: TeamMemberOption[];
  tags: ContactTagView[];
  onRun: (body: Record<string, unknown>) => Promise<void>;
}) {
  return (
    <div className="flex flex-wrap items-center gap-2 border-b border-border bg-primary/5 px-3 py-2" data-testid="bulk-actions">
      <span className="text-xs font-medium text-primary">{count} selected</span>
      <select
        aria-label="Bulk assign"
        defaultValue=""
        onChange={(event) => {
          if (event.target.value) void onRun({ action: 'assign', assignedToUserId: event.target.value });
        }}
        className="h-7 rounded border border-input bg-background px-1 text-[11px]"
      >
        <option value="">Assign…</option>
        {members.map((member) => (
          <option key={member.userId} value={member.userId}>
            {member.displayName ?? member.email}
          </option>
        ))}
      </select>
      <select
        aria-label="Bulk status"
        defaultValue=""
        onChange={(event) => {
          if (event.target.value) void onRun({ action: 'status', status: event.target.value });
        }}
        className="h-7 rounded border border-input bg-background px-1 text-[11px]"
      >
        <option value="">Status…</option>
        <option value="OPEN">Open</option>
        <option value="PENDING">Pending</option>
        <option value="RESOLVED">Resolved</option>
      </select>
      <select
        aria-label="Bulk priority"
        defaultValue=""
        onChange={(event) => {
          if (event.target.value) void onRun({ action: 'priority', priority: event.target.value });
        }}
        className="h-7 rounded border border-input bg-background px-1 text-[11px]"
      >
        <option value="">Priority…</option>
        <option value="NORMAL">Normal</option>
        <option value="HIGH">High</option>
        <option value="URGENT">Urgent</option>
      </select>
      {tags.length > 0 ? (
        <select
          aria-label="Bulk tag"
          defaultValue=""
          onChange={(event) => {
            if (event.target.value) void onRun({ action: 'tag', tagId: event.target.value });
          }}
          className="h-7 rounded border border-input bg-background px-1 text-[11px]"
        >
          <option value="">Add tag…</option>
          {tags.map((tag) => (
            <option key={tag.id} value={tag.id}>
              {tag.name}
            </option>
          ))}
        </select>
      ) : null}
      <Button type="button" size="sm" variant="outline" onClick={() => void onRun({ action: 'archive' })}>
        Archive
      </Button>
    </div>
  );
}
