'use client';

import * as React from 'react';
import {
  Archive,
  ArchiveRestore,
  ArrowDown,
  ArrowLeft,
  Bot,
  ChevronUp,
  Hand,
  Info,
  Paperclip,
  Play,
  Send,
  X,
  Zap,
} from 'lucide-react';
import { Alert, Badge, Button, Spinner, Textarea, cn } from '@cloudvision/ui';
import type { ConversationSummary } from '@cloudvision/shared';
import {
  CONVERSATION_PRIORITY_LABELS,
  CONVERSATION_STATUS_LABELS,
  formatResponseDuration,
  serviceWindowRemainingMs,
  type ConversationPriority,
  type ConversationWorkflowStatus,
  type SavedReplyView,
} from '@cloudvision/shared/team-inbox';
import { ChatWallpaper } from './chat-wallpaper';
import { DateSeparator, MessageBubble, dayLabel } from './message-bubble';
import { useChatScroll } from './use-chat-scroll';
import type { ThreadItem } from './optimistic-sends';
import type { TeamMemberOption } from './conversation-list';

export interface ChatThreadProps {
  conversation: ConversationSummary;
  /** Persisted messages, then this conversation's still-unconfirmed sends. */
  items: ThreadItem[];
  loading: boolean;
  hasMoreBefore: boolean;
  loadingOlder: boolean;
  onLoadOlder: () => void;
  /** Render key of the message this user just sent, if any. */
  ownPendingMessageId: string | null;
  /** Returns immediately: the send is shown optimistically and runs in the background. */
  onSend: (body: string) => void;
  /** Re-sends a failed message (see TeamInboxClient.retry for the rules). */
  onRetry: (item: ThreadItem) => void;
  /** Image/audio use the existing dedicated upload endpoints, not the text path. */
  onSendAttachment: (file: File, kind: 'image' | 'audio', caption: string) => Promise<void>;
  onArchive: () => void;
  archived: boolean;
  canReply: boolean;
  savedReplies: SavedReplyView[];
  members: TeamMemberOption[];
  aiHandoverState: 'AI' | 'HUMAN' | 'PAUSED' | null;
  onTakeOver: () => void;
  onResumeAi: () => void;
  onStatusChange: (status: ConversationWorkflowStatus) => void;
  onPriorityChange: (priority: ConversationPriority) => void;
  onAssign: (userId: string | null) => void;
  onToggleCrm: () => void;
  crmOpen: boolean;
  /** Mobile only: returns to the conversation list. */
  onBack?: () => void;
}

export function ChatThread(props: ChatThreadProps) {
  const { conversation, items, loading, hasMoreBefore, loadingOlder, onLoadOlder } = props;
  const scrollRef = React.useRef<HTMLDivElement | null>(null);
  const contentRef = React.useRef<HTMLDivElement | null>(null);

  // Keys, not ids: an optimistic bubble and the persisted message it becomes
  // share one, so reconciliation is invisible to the scroll hook.
  const messageIds = React.useMemo(() => items.map((item) => item.key), [items]);
  const scroll = useChatScroll({
    containerRef: scrollRef,
    contentRef,
    conversationId: conversation.id,
    messageIds,
    isLoading: loading,
    ownPendingMessageId: props.ownPendingMessageId,
  });

  const loadOlder = () => {
    // Anchor first: the prepend must not move what the reader is looking at.
    scroll.captureHistoryAnchor();
    onLoadOlder();
  };

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col">
      <ChatHeader {...props} />

      <ChatWallpaper>
        <div
          ref={scrollRef}
          onScroll={scroll.onScroll}
          data-testid="message-scroll"
          className="relative min-h-0 flex-1 overflow-y-auto px-3 py-3"
        >
          <div ref={contentRef} className="space-y-2">
          {hasMoreBefore ? (
            <div className="flex justify-center pb-1">
              <Button type="button" size="sm" variant="outline" onClick={loadOlder} disabled={loadingOlder}>
                {loadingOlder ? <Spinner className="h-3 w-3" /> : <ChevronUp className="h-3 w-3" />}
                Load earlier messages
              </Button>
            </div>
          ) : null}

          {loading ? (
            <ThreadSkeleton />
          ) : items.length === 0 ? (
            <p className="py-8 text-center text-xs text-muted-foreground" data-testid="thread-empty">
              No messages in this conversation yet.
            </p>
          ) : (
            items.map((item, index) => {
              const label = dayLabel(item.message.createdAt);
              const previous = index > 0 ? items[index - 1] : null;
              const showDay = !previous || dayLabel(previous.message.createdAt) !== label;
              const canRetry =
                props.canReply &&
                conversation.customerServiceWindowOpen &&
                item.message.direction === 'OUTBOUND' &&
                item.message.type === 'TEXT' &&
                Boolean(item.message.body) &&
                (item.pending?.state === 'failed' || (!item.pending && item.message.status === 'FAILED'));
              return (
                <React.Fragment key={item.key}>
                  {showDay ? <DateSeparator date={label} /> : null}
                  <MessageBubble
                    message={item.message}
                    pending={item.pending}
                    onRetry={canRetry ? () => props.onRetry(item) : undefined}
                    onMediaLoad={scroll.onMediaLoad}
                  />
                </React.Fragment>
              );
            })
          )}
          </div>
        </div>

        {scroll.hasUnseenBelow ? (
          <button
            type="button"
            onClick={() => scroll.jumpToLatest()}
            data-testid="jump-to-latest"
            className="absolute bottom-3 left-1/2 z-10 flex -translate-x-1/2 items-center gap-1 rounded-full bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground shadow-lg"
          >
            <ArrowDown className="h-3 w-3" aria-hidden />
            New messages
          </button>
        ) : null}
      </ChatWallpaper>

      <Composer {...props} />
    </div>
  );
}

function ChatHeader(props: ChatThreadProps) {
  const { conversation, aiHandoverState } = props;
  const name = conversation.contactDisplayName ?? `+${conversation.contactWaId}`;
  const remaining = serviceWindowRemainingMs(conversation.lastInboundAt);
  const status = (conversation.status === 'CLOSED' ? 'OPEN' : conversation.status) as ConversationWorkflowStatus;

  return (
    <div
      data-testid="conversation-header"
      className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-border bg-card px-3 py-2"
    >
      {props.onBack ? (
        <button
          type="button"
          onClick={props.onBack}
          aria-label="Back to conversations"
          // A bare 16px icon is not a touch target: this keeps the icon the
          // same size but gives it a finger-sized hit area on phones, where
          // it is the only way back to the list.
          className="-ml-1.5 flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-muted-foreground hover:bg-muted lg:hidden"
        >
          <ArrowLeft className="h-5 w-5" aria-hidden />
        </button>
      ) : null}

      <span
        aria-hidden
        className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-muted text-[11px] font-medium text-muted-foreground"
      >
        {name.replace(/^\+/, '').slice(0, 2).toUpperCase()}
      </span>

      <div className="min-w-0">
        <p className="truncate text-sm font-medium text-foreground">{name}</p>
        <p className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
          <span>+{conversation.contactWaId}</span>
          <span
            className={cn(
              'rounded px-1 py-px',
              conversation.customerServiceWindowOpen ? 'bg-emerald-500/15 text-emerald-400' : 'bg-amber-500/15 text-amber-300',
            )}
            title="WhatsApp only allows free-form replies within 24 hours of the customer's last message."
          >
            {conversation.customerServiceWindowOpen
              ? remaining
                ? `24h · ${formatResponseDuration(remaining)} left`
                : '24h open'
              : 'Outside 24h window'}
          </span>
        </p>
      </div>

      <div className="ml-auto flex flex-wrap items-center gap-1">
        <select
          aria-label="Assigned to"
          value={conversation.assignedTo?.userId ?? ''}
          onChange={(event) => props.onAssign(event.target.value || null)}
          className="h-7 max-w-[120px] rounded border border-input bg-background px-1 text-[11px]"
        >
          <option value="">Unassigned</option>
          {props.members.map((member) => (
            <option key={member.userId} value={member.userId}>
              {member.displayName ?? member.email}
            </option>
          ))}
        </select>

        <select
          aria-label="Conversation status"
          value={status}
          onChange={(event) => props.onStatusChange(event.target.value as ConversationWorkflowStatus)}
          className="h-7 rounded border border-input bg-background px-1 text-[11px]"
        >
          {(['OPEN', 'PENDING', 'RESOLVED'] as const).map((value) => (
            <option key={value} value={value}>
              {CONVERSATION_STATUS_LABELS[value]}
            </option>
          ))}
        </select>

        <select
          aria-label="Priority"
          value={conversation.priority ?? 'NORMAL'}
          onChange={(event) => props.onPriorityChange(event.target.value as ConversationPriority)}
          className="h-7 rounded border border-input bg-background px-1 text-[11px]"
        >
          {(['NORMAL', 'HIGH', 'URGENT'] as const).map((value) => (
            <option key={value} value={value}>
              {CONVERSATION_PRIORITY_LABELS[value]}
            </option>
          ))}
        </select>

        {aiHandoverState ? (
          <>
            <Badge
              variant={aiHandoverState === 'AI' ? 'success' : aiHandoverState === 'HUMAN' ? 'warning' : 'neutral'}
              data-testid="ai-state-badge"
            >
              <Bot className="mr-1 inline h-3 w-3" aria-hidden />
              {aiHandoverState === 'AI' ? 'AI active' : aiHandoverState === 'HUMAN' ? 'Human takeover' : 'AI paused'}
            </Badge>
            {aiHandoverState === 'AI' ? (
              <Button type="button" size="sm" variant="outline" onClick={props.onTakeOver}>
                <Hand className="h-3 w-3" /> Take over
              </Button>
            ) : (
              <Button type="button" size="sm" variant="outline" onClick={props.onResumeAi}>
                <Play className="h-3 w-3" /> Resume AI
              </Button>
            )}
          </>
        ) : null}

        <button
          type="button"
          onClick={props.onArchive}
          aria-label={props.archived ? 'Restore conversation' : 'Archive conversation'}
          className="rounded p-1.5 transition-colors hover:bg-muted"
        >
          {props.archived ? <ArchiveRestore className="h-4 w-4" aria-hidden /> : <Archive className="h-4 w-4" aria-hidden />}
        </button>
        <button
          type="button"
          onClick={props.onToggleCrm}
          aria-label={props.crmOpen ? 'Hide contact details' : 'Show contact details'}
          aria-pressed={props.crmOpen}
          className={cn('rounded p-1.5 transition-colors', props.crmOpen ? 'bg-primary/10 text-primary' : 'hover:bg-muted')}
        >
          <Info className="h-4 w-4" aria-hidden />
        </button>
      </div>
    </div>
  );
}

function Composer(props: ChatThreadProps) {
  const [value, setValue] = React.useState('');
  const [sending, setSending] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [showReplies, setShowReplies] = React.useState(false);
  const [replySearch, setReplySearch] = React.useState('');
  const [attachment, setAttachment] = React.useState<{ file: File; kind: 'image' | 'audio' } | null>(null);
  const inputRef = React.useRef<HTMLTextAreaElement | null>(null);
  const fileRef = React.useRef<HTMLInputElement | null>(null);
  /**
   * The text as last typed, readable synchronously. Clearing it the instant
   * a send starts is what stops a double Enter or a double click from sending
   * the same message twice before React has re-rendered.
   */
  const valueRef = React.useRef('');
  const setText = (next: string | ((current: string) => string)) => {
    const resolved = typeof next === 'function' ? next(valueRef.current) : next;
    valueRef.current = resolved;
    setValue(resolved);
  };

  // A new conversation starts with an empty composer.
  React.useEffect(() => {
    valueRef.current = '';
    setValue('');
    setError(null);
  }, [props.conversation.id]);

  const filtered = props.savedReplies.filter((reply) => {
    const needle = replySearch.trim().toLowerCase();
    if (!needle) return true;
    return (
      reply.title.toLowerCase().includes(needle) ||
      (reply.shortcut ?? '').toLowerCase().includes(needle) ||
      reply.body.toLowerCase().includes(needle)
    );
  });

  /**
   * Choosing a saved reply only fills the box. Nothing is sent and nothing is
   * billed until the person presses Send, so they can edit first.
   */
  const insertReply = (body: string) => {
    setText((current) => (current.trim() ? `${current.trim()} ${body}` : body));
    setShowReplies(false);
    setReplySearch('');
    inputRef.current?.focus();
  };

  async function send() {
    const body = valueRef.current.trim();
    if (!attachment) {
      // Text: optimistic. The bubble, the cleared box and the scroll all
      // happen now; delivery (and any failure) shows on the bubble itself.
      if (!body) return;
      setText('');
      setError(null);
      props.onSend(body);
      inputRef.current?.focus();
      return;
    }
    // Attachments still wait for their upload endpoint.
    if (sending) return;
    setSending(true);
    setError(null);
    try {
      await props.onSendAttachment(attachment.file, attachment.kind, body);
      setAttachment(null);
      if (fileRef.current) fileRef.current.value = '';
      setText('');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'That message could not be sent.');
    } finally {
      setSending(false);
    }
  }

  if (!props.canReply) {
    return (
      <div className="shrink-0 border-t border-border bg-card px-3 py-3">
        <p className="text-xs text-muted-foreground">You do not have permission to reply in this inbox.</p>
      </div>
    );
  }

  return (
    <div className="relative shrink-0 border-t border-border bg-card px-3 py-2">
      {error ? (
        <Alert className="mb-2 py-2 text-xs">{error}</Alert>
      ) : !props.conversation.customerServiceWindowOpen ? (
        <p className="mb-2 text-[11px] text-amber-300">
          The 24-hour window is closed — send an approved template from Templates to reopen this conversation.
        </p>
      ) : null}

      {showReplies ? (
        <div
          data-testid="saved-replies-panel"
          className="absolute bottom-full left-3 right-3 mb-1 max-h-60 overflow-y-auto rounded-lg border border-border bg-card p-2 shadow-lg"
        >
          <input
            autoFocus
            value={replySearch}
            onChange={(event) => setReplySearch(event.target.value)}
            placeholder="Search saved replies…"
            aria-label="Search saved replies"
            className="mb-1 h-7 w-full rounded border border-input bg-background px-2 text-xs"
          />
          {filtered.length === 0 ? (
            <p className="p-2 text-xs text-muted-foreground">No saved replies match.</p>
          ) : (
            filtered.map((reply) => (
              <button
                key={reply.id}
                type="button"
                onClick={() => insertReply(reply.body)}
                className="block w-full rounded px-2 py-1.5 text-left hover:bg-muted"
              >
                <span className="flex items-center gap-1 text-xs font-medium text-foreground">
                  {reply.title}
                  {reply.shortcut ? <span className="text-[10px] text-muted-foreground">/{reply.shortcut}</span> : null}
                </span>
                <span className="block truncate text-[11px] text-muted-foreground">{reply.body}</span>
              </button>
            ))
          )}
        </div>
      ) : null}

      {attachment ? (
        <div className="mb-2 flex items-center gap-2 rounded border border-border bg-muted/40 px-2 py-1 text-xs">
          <Paperclip className="h-3 w-3" aria-hidden />
          <span className="min-w-0 flex-1 truncate">{attachment.file.name}</span>
          <button
            type="button"
            onClick={() => {
              setAttachment(null);
              if (fileRef.current) fileRef.current.value = '';
            }}
            aria-label="Remove attachment"
          >
            <X className="h-3 w-3" aria-hidden />
          </button>
        </div>
      ) : null}

      <input
        ref={fileRef}
        type="file"
        accept="image/jpeg,image/png,audio/aac,audio/amr,audio/mpeg,audio/mp4,audio/ogg"
        className="hidden"
        onChange={(event) => {
          const file = event.target.files?.[0];
          if (file) setAttachment({ file, kind: file.type.startsWith('audio/') ? 'audio' : 'image' });
        }}
      />

      <div className="flex items-end gap-2">
        <button
          type="button"
          onClick={() => fileRef.current?.click()}
          aria-label="Attach a file"
          className="mb-1 rounded p-1.5 text-muted-foreground transition-colors hover:bg-muted"
        >
          <Paperclip className="h-4 w-4" aria-hidden />
        </button>
        <button
          type="button"
          onClick={() => setShowReplies((open) => !open)}
          aria-label="Quick replies"
          aria-expanded={showReplies}
          className="mb-1 rounded p-1.5 text-muted-foreground transition-colors hover:bg-muted"
        >
          <Zap className="h-4 w-4" aria-hidden />
        </button>

        <Textarea
          ref={inputRef}
          rows={1}
          value={value}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            // Enter sends, Shift+Enter keeps multiline working.
            if (event.key === 'Enter' && !event.shiftKey) {
              event.preventDefault();
              void send();
            }
            if (event.key === '/' && value === '') setShowReplies(true);
          }}
          placeholder="Type a message…   (/ for saved replies)"
          aria-label="Message"
          className="max-h-32 min-h-[38px] flex-1 resize-y py-2 text-sm"
        />

        <Button
          type="button"
          onClick={send}
          disabled={sending || (!value.trim() && !attachment)}
          className="mb-0.5"
          aria-label="Send"
        >
          {sending ? <Spinner className="h-4 w-4" /> : <Send className="h-4 w-4" />}
        </Button>
      </div>
    </div>
  );
}

function ThreadSkeleton() {
  return (
    <div className="space-y-3" data-testid="thread-skeleton">
      {[0, 1, 2, 3, 4].map((index) => (
        <div key={index} className={cn('flex', index % 2 ? 'justify-end' : 'justify-start')}>
          <span
            className={cn(
              'h-10 animate-pulse rounded-2xl bg-muted',
              index % 3 === 0 ? 'w-40' : index % 3 === 1 ? 'w-56' : 'w-32',
            )}
          />
        </div>
      ))}
    </div>
  );
}
