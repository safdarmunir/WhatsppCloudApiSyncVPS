'use client';

import * as React from 'react';
import { CheckSquare, Filter, Plus, Search, Square, X } from 'lucide-react';
import { Badge, Button, Input, Spinner, cn } from '@cloudvision/ui';
import type { ConversationSummary } from '@cloudvision/shared';
import type {
  ContactTagView,
  ConversationAiFilter,
  ConversationPriority,
  ConversationView,
} from '@cloudvision/shared/team-inbox';

export interface TeamMemberOption {
  userId: string;
  displayName: string | null;
  email: string;
}

export interface ConversationFilters {
  view: ConversationView;
  assignment: 'all' | 'mine' | 'unassigned' | 'assigned';
  assignedToUserId?: string;
  priority?: ConversationPriority;
  aiState: ConversationAiFilter;
  tagIds: string[];
  search: string;
}

export interface ConversationListProps {
  conversations: ConversationSummary[];
  counts: { open: number; unread: number; pending: number; resolved: number };
  filters: ConversationFilters;
  onFiltersChange: (next: ConversationFilters) => void;
  selectedId: string | null;
  onSelect: (id: string) => void;
  loading: boolean;
  tags: ContactTagView[];
  members: TeamMemberOption[];
  /** Bulk mode is opt-in so ordinary browsing is not cluttered with checkboxes. */
  selection: string[];
  onSelectionChange: (ids: string[]) => void;
  bulkMode: boolean;
  onBulkModeChange: (on: boolean) => void;
  total: number;
  onLoadMore: () => void;
  hasMore: boolean;
  /** Absent when the member may not start a conversation. */
  onNewMessage?: () => void;
}

const VIEW_TABS: Array<{ value: ConversationView; label: string; countKey?: keyof ConversationListProps['counts'] }> = [
  { value: 'open', label: 'Open', countKey: 'open' },
  { value: 'unread', label: 'Unread', countKey: 'unread' },
  { value: 'pending', label: 'Pending', countKey: 'pending' },
  { value: 'resolved', label: 'Resolved', countKey: 'resolved' },
];

const ASSIGNMENT_TABS: Array<{ value: ConversationFilters['assignment']; label: string }> = [
  { value: 'all', label: 'All team' },
  { value: 'mine', label: 'Mine' },
  { value: 'unassigned', label: 'Unassigned' },
];

export function ConversationList(props: ConversationListProps) {
  const { conversations, counts, filters, onFiltersChange, selectedId, onSelect, loading, tags, members } = props;
  const [showFilters, setShowFilters] = React.useState(false);

  const set = (patch: Partial<ConversationFilters>) => onFiltersChange({ ...filters, ...patch });
  const secondaryActive =
    Boolean(filters.priority) || filters.aiState !== 'any' || filters.tagIds.length > 0 || Boolean(filters.assignedToUserId);

  return (
    <div className="flex h-full min-h-0 flex-col border-r border-border bg-card">
      {props.onNewMessage ? (
        <div className="shrink-0 border-b border-border p-2">
          <Button type="button" size="sm" className="w-full" onClick={props.onNewMessage}>
            <Plus className="h-3.5 w-3.5" /> New message
          </Button>
        </div>
      ) : null}

      {/* Status tabs */}
      <div className="flex shrink-0 gap-1 border-b border-border p-2" role="tablist" aria-label="Conversation status">
        {VIEW_TABS.map((tab) => {
          const active = filters.view === tab.value;
          const count = tab.countKey ? counts[tab.countKey] : 0;
          return (
            <button
              key={tab.value}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => set({ view: tab.value })}
              className={cn(
                'flex-1 rounded-md px-2 py-1.5 text-xs font-medium transition-colors',
                active ? 'bg-primary/10 text-primary' : 'text-muted-foreground hover:bg-muted',
              )}
            >
              {tab.label}
              {count > 0 ? <span className="ml-1 opacity-70">{count}</span> : null}
            </button>
          );
        })}
      </div>

      {/* Assignment + filters */}
      <div className="flex shrink-0 items-center gap-1 border-b border-border px-2 py-1.5">
        {ASSIGNMENT_TABS.map((tab) => (
          <button
            key={tab.value}
            type="button"
            onClick={() => set({ assignment: tab.value, assignedToUserId: undefined })}
            aria-pressed={filters.assignment === tab.value && !filters.assignedToUserId}
            className={cn(
              // nowrap: "All team" is two words and must stay on one line,
              // otherwise the filter row grows to two rows at 320px.
              'shrink-0 whitespace-nowrap rounded px-2 py-1 text-[11px] transition-colors',
              filters.assignment === tab.value && !filters.assignedToUserId
                ? 'bg-muted font-medium text-foreground'
                : 'text-muted-foreground hover:bg-muted/60',
            )}
          >
            {tab.label}
          </button>
        ))}
        <select
          aria-label="Filter by agent"
          value={filters.assignedToUserId ?? ''}
          onChange={(event) => set({ assignedToUserId: event.target.value || undefined, assignment: 'all' })}
          className="ml-auto h-7 w-[72px] shrink-0 rounded border border-input bg-background px-1 text-[11px]"
        >
          <option value="">Agent</option>
          {members.map((member) => (
            <option key={member.userId} value={member.userId}>
              {member.displayName ?? member.email}
            </option>
          ))}
        </select>
        <button
          type="button"
          onClick={() => setShowFilters((open) => !open)}
          aria-label="More filters"
          aria-expanded={showFilters}
          className={cn(
            'rounded p-1.5 transition-colors',
            secondaryActive ? 'bg-primary/10 text-primary' : 'text-muted-foreground hover:bg-muted',
          )}
        >
          <Filter className="h-3.5 w-3.5" aria-hidden />
        </button>
      </div>

      {/* Secondary filters, tucked away until asked for */}
      {showFilters ? (
        <div className="shrink-0 space-y-2 border-b border-border bg-muted/30 p-2" data-testid="secondary-filters">
          <div className="flex items-center gap-2">
            <label className="w-14 text-[11px] text-muted-foreground" htmlFor="filter-priority">
              Priority
            </label>
            <select
              id="filter-priority"
              value={filters.priority ?? ''}
              onChange={(event) => set({ priority: (event.target.value || undefined) as ConversationPriority | undefined })}
              className="h-7 flex-1 rounded border border-input bg-background px-1 text-[11px]"
            >
              <option value="">Any</option>
              <option value="NORMAL">Normal</option>
              <option value="HIGH">High</option>
              <option value="URGENT">Urgent</option>
            </select>
          </div>
          <div className="flex items-center gap-2">
            <label className="w-14 text-[11px] text-muted-foreground" htmlFor="filter-ai">
              AI state
            </label>
            <select
              id="filter-ai"
              value={filters.aiState}
              onChange={(event) => set({ aiState: event.target.value as ConversationAiFilter })}
              className="h-7 flex-1 rounded border border-input bg-background px-1 text-[11px]"
            >
              <option value="any">Any</option>
              <option value="AI">AI active</option>
              <option value="HUMAN">Human takeover</option>
              <option value="PAUSED">AI paused</option>
            </select>
          </div>
          <div className="flex flex-wrap gap-1">
            {tags.map((tag) => {
              const active = filters.tagIds.includes(tag.id);
              return (
                <button
                  key={tag.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() =>
                    set({ tagIds: active ? filters.tagIds.filter((id) => id !== tag.id) : [...filters.tagIds, tag.id] })
                  }
                  className={cn(
                    'rounded-full border px-2 py-0.5 text-[10px] transition-colors',
                    active ? 'border-primary bg-primary/10 text-primary' : 'border-border text-muted-foreground hover:bg-muted',
                  )}
                >
                  {tag.name}
                </button>
              );
            })}
            {tags.length === 0 ? <span className="text-[11px] text-muted-foreground">No tags yet.</span> : null}
          </div>
          {secondaryActive ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => set({ priority: undefined, aiState: 'any', tagIds: [], assignedToUserId: undefined })}
            >
              <X className="h-3 w-3" /> Clear
            </Button>
          ) : null}
        </div>
      ) : null}

      {/* Search */}
      <div className="shrink-0 border-b border-border p-2">
        <div className="relative">
          <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={filters.search}
            onChange={(event) => set({ search: event.target.value })}
            placeholder="Search conversations…"
            aria-label="Search conversations"
            className="h-8 pl-7 text-xs"
          />
        </div>
      </div>

      {/* Bulk bar */}
      <BulkBar {...props} />

      {/* Rows */}
      <div className="min-h-0 flex-1 overflow-y-auto" data-testid="conversation-scroll">
        {loading && conversations.length === 0 ? (
          <ListSkeleton />
        ) : conversations.length === 0 ? (
          <p className="p-4 text-xs text-muted-foreground">No conversations match these filters.</p>
        ) : (
          <>
            {conversations.map((conversation) => (
              <ConversationRow
                key={conversation.id}
                conversation={conversation}
                selected={conversation.id === selectedId}
                onSelect={() => onSelect(conversation.id)}
                bulkMode={props.bulkMode}
                checked={props.selection.includes(conversation.id)}
                onToggle={() =>
                  props.onSelectionChange(
                    props.selection.includes(conversation.id)
                      ? props.selection.filter((id) => id !== conversation.id)
                      : [...props.selection, conversation.id],
                  )
                }
              />
            ))}
            {props.hasMore ? (
              <div className="p-2">
                <Button type="button" variant="outline" size="sm" className="w-full" onClick={props.onLoadMore}>
                  Load more ({props.total - conversations.length} left)
                </Button>
              </div>
            ) : null}
          </>
        )}
      </div>
    </div>
  );
}

function BulkBar(props: ConversationListProps) {
  if (!props.bulkMode) {
    return (
      <div className="flex shrink-0 items-center justify-between px-2 py-1">
        <span className="text-[11px] text-muted-foreground">{props.total} conversations</span>
        <button
          type="button"
          onClick={() => props.onBulkModeChange(true)}
          className="rounded px-1.5 py-0.5 text-[11px] text-muted-foreground hover:bg-muted"
        >
          Select
        </button>
      </div>
    );
  }
  return (
    <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border bg-primary/5 px-2 py-1.5">
      <span className="text-[11px] font-medium text-primary" data-testid="selection-count">
        {props.selection.length} selected
      </span>
      <Button
        type="button"
        size="sm"
        variant="ghost"
        onClick={() => {
          props.onBulkModeChange(false);
          props.onSelectionChange([]);
        }}
      >
        Cancel
      </Button>
    </div>
  );
}

function ConversationRow({
  conversation,
  selected,
  onSelect,
  bulkMode,
  checked,
  onToggle,
}: {
  conversation: ConversationSummary;
  selected: boolean;
  onSelect: () => void;
  bulkMode: boolean;
  checked: boolean;
  onToggle: () => void;
}) {
  const name = conversation.contactDisplayName ?? `+${conversation.contactWaId}`;
  const priority = conversation.priority ?? 'NORMAL';

  return (
    <div
      className={cn(
        'flex w-full items-start gap-2 border-b border-border/60 px-2 py-2 text-left transition-colors',
        selected ? 'bg-primary/5' : 'hover:bg-muted/50',
      )}
      data-testid="conversation-row"
    >
      {bulkMode ? (
        <button type="button" onClick={onToggle} aria-label={`Select ${name}`} className="mt-1 text-muted-foreground">
          {checked ? <CheckSquare className="h-4 w-4 text-primary" /> : <Square className="h-4 w-4" />}
        </button>
      ) : (
        <span
          aria-hidden
          className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-muted text-[11px] font-medium text-muted-foreground"
        >
          {initials(name)}
        </span>
      )}

      <button type="button" onClick={onSelect} className="min-w-0 flex-1 text-left">
        <span className="flex items-baseline justify-between gap-2">
          <span className="truncate text-[13px] font-medium text-foreground">{name}</span>
          <span className="shrink-0 text-[10px] text-muted-foreground">
            {conversation.lastMessageAt ? shortTime(conversation.lastMessageAt) : ''}
          </span>
        </span>

        <span className="mt-0.5 flex items-center gap-1">
          <span className="min-w-0 flex-1 truncate text-[11px] text-muted-foreground">
            {conversation.lastMessagePreview ?? 'No messages yet'}
          </span>
          {conversation.unreadCount > 0 ? (
            <Badge variant="primary" className="shrink-0 px-1.5 py-0 text-[10px]">
              {conversation.unreadCount}
            </Badge>
          ) : null}
        </span>

        <span className="mt-1 flex flex-wrap items-center gap-1">
          <span className="text-[10px] text-muted-foreground">
            {conversation.assignedTo
              ? (conversation.assignedTo.displayName ?? conversation.assignedTo.email)
              : 'Unassigned'}
          </span>
          {priority !== 'NORMAL' ? (
            <span
              className={cn(
                'rounded px-1 text-[9px] font-medium uppercase',
                priority === 'URGENT' ? 'bg-red-500/15 text-red-400' : 'bg-amber-500/15 text-amber-300',
              )}
            >
              {priority}
            </span>
          ) : null}
          {(conversation.tags ?? []).slice(0, 2).map((tag) => (
            <span key={tag.id} className="rounded-full border border-border px-1.5 text-[9px] text-muted-foreground">
              {tag.name}
            </span>
          ))}
        </span>
      </button>
    </div>
  );
}

function ListSkeleton() {
  return (
    <div className="space-y-2 p-2" data-testid="conversation-skeleton">
      {[0, 1, 2, 3, 4, 5].map((index) => (
        <div key={index} className="flex items-start gap-2">
          <span className="h-8 w-8 shrink-0 animate-pulse rounded-full bg-muted" />
          <span className="flex-1 space-y-1">
            <span className="block h-3 w-1/2 animate-pulse rounded bg-muted" />
            <span className="block h-2.5 w-3/4 animate-pulse rounded bg-muted" />
          </span>
        </div>
      ))}
      <div className="flex justify-center pt-2">
        <Spinner className="h-4 w-4" />
      </div>
    </div>
  );
}

function initials(name: string): string {
  const cleaned = name.replace(/^\+/, '').trim();
  const parts = cleaned.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) return (parts[0]![0]! + parts[1]![0]!).toUpperCase();
  return cleaned.slice(0, 2).toUpperCase();
}

function shortTime(iso: string): string {
  const date = new Date(iso);
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth() && date.getDate() === now.getDate();
  if (sameDay) return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return date.toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
}
