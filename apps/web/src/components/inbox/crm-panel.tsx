'use client';

import * as React from 'react';
import { Plus, StickyNote, Tag as TagIcon, X } from 'lucide-react';
import { Button, Spinner, Textarea } from '@cloudvision/ui';
import type { ConversationSummary } from '@cloudvision/shared';
import {
  CONVERSATION_PRIORITY_LABELS,
  CONVERSATION_STATUS_LABELS,
  formatResponseDuration,
  type ContactTagView,
  type ConversationActivityView,
  type ConversationWorkflowStatus,
  type InternalNoteView,
} from '@cloudvision/shared/team-inbox';

export interface CrmPanelProps {
  conversation: ConversationSummary;
  tags: ContactTagView[];
  allTags: ContactTagView[];
  notes: InternalNoteView[];
  activity: ConversationActivityView[];
  loading: boolean;
  canEdit: boolean;
  aiHandoverState: 'AI' | 'HUMAN' | 'PAUSED' | null;
  onAddTag: (tagId: string) => void;
  onRemoveTag: (tagId: string) => void;
  onAddNote: (body: string) => Promise<void>;
  onClose: () => void;
}

/**
 * The contact/CRM side panel.
 *
 * Everything here is internal: notes the customer never sees, workflow state
 * and the decision history. Nothing in this panel can send a message.
 */
export function CrmPanel(props: CrmPanelProps) {
  const { conversation } = props;
  const name = conversation.contactDisplayName ?? `+${conversation.contactWaId}`;
  const status = (conversation.status === 'CLOSED' ? 'OPEN' : conversation.status) as ConversationWorkflowStatus;

  return (
    <aside
      data-testid="crm-panel"
      className="flex h-full min-h-0 w-full flex-col border-l border-border bg-card lg:w-[340px]"
    >
      <div className="flex shrink-0 items-center justify-between border-b border-border px-3 py-2">
        <h2 className="text-sm font-medium text-foreground">Contact</h2>
        <button type="button" onClick={props.onClose} aria-label="Close contact details" className="rounded p-1 hover:bg-muted">
          <X className="h-4 w-4" aria-hidden />
        </button>
      </div>

      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-3">
        <section>
          <p className="text-sm font-medium text-foreground">{name}</p>
          <p className="text-xs text-muted-foreground">+{conversation.contactWaId}</p>
          <dl className="mt-2 space-y-1 text-xs">
            <Row label="Status" value={CONVERSATION_STATUS_LABELS[status]} />
            <Row label="Priority" value={CONVERSATION_PRIORITY_LABELS[conversation.priority ?? 'NORMAL']} />
            <Row
              label="Answering"
              value={
                props.aiHandoverState === 'AI'
                  ? 'AI agent'
                  : props.aiHandoverState === 'HUMAN'
                    ? 'Human (taken over)'
                    : props.aiHandoverState === 'PAUSED'
                      ? 'AI paused'
                      : 'Team'
              }
            />
            <Row
              label="Assigned"
              value={
                conversation.assignedTo
                  ? (conversation.assignedTo.displayName ?? conversation.assignedTo.email)
                  : 'Unassigned'
              }
            />
            {/* The contact fields CloudVision already stores. This release
                deliberately reuses them rather than adding a generic
                custom-field system. */}
            {conversation.contact?.companyName ? (
              <Row label="Company" value={conversation.contact.companyName} />
            ) : null}
            {conversation.contact?.city ? <Row label="City" value={conversation.contact.city} /> : null}
            {conversation.contact?.email ? <Row label="Email" value={conversation.contact.email} /> : null}
            <Row
              label="Customer since"
              value={conversation.contact ? new Date(conversation.contact.createdAt).toLocaleDateString() : '—'}
            />
            <Row
              label="Last inbound"
              value={conversation.lastInboundAt ? new Date(conversation.lastInboundAt).toLocaleString() : '—'}
            />
            <Row label="First reply" value={formatResponseDuration(conversation.firstHumanResponseMs) ?? '—'} />
            <Row label="Latest reply" value={formatResponseDuration(conversation.lastHumanResponseMs) ?? '—'} />
          </dl>
        </section>

        {conversation.contact?.notes ? (
          <section>
            <h3 className="mb-1.5 text-xs font-semibold text-foreground">Contact notes</h3>
            <p className="whitespace-pre-wrap rounded border border-border bg-muted/30 p-2 text-xs text-foreground">
              {conversation.contact.notes}
            </p>
          </section>
        ) : null}

        <section>
          <h3 className="mb-1.5 flex items-center gap-1 text-xs font-semibold text-foreground">
            <TagIcon className="h-3 w-3" aria-hidden />
            Tags
          </h3>
          <div className="flex flex-wrap gap-1">
            {props.tags.map((tag) => (
              <span
                key={tag.id}
                className="inline-flex items-center gap-1 rounded-full border border-border bg-muted/50 px-2 py-0.5 text-[11px]"
              >
                {tag.name}
                {props.canEdit ? (
                  <button type="button" onClick={() => props.onRemoveTag(tag.id)} aria-label={`Remove tag ${tag.name}`}>
                    <X className="h-2.5 w-2.5 opacity-60 hover:opacity-100" aria-hidden />
                  </button>
                ) : null}
              </span>
            ))}
            {props.tags.length === 0 ? <span className="text-[11px] text-muted-foreground">No tags yet.</span> : null}
          </div>
          {props.canEdit ? <AddTag allTags={props.allTags} current={props.tags} onAdd={props.onAddTag} /> : null}
        </section>

        <section>
          <h3 className="mb-1.5 flex items-center gap-1 text-xs font-semibold text-foreground">
            <StickyNote className="h-3 w-3" aria-hidden />
            Internal notes
          </h3>
          <p className="mb-1.5 text-[10px] text-muted-foreground">
            Only your team sees these. They are never sent to the customer.
          </p>
          {props.canEdit ? <AddNote onAddNote={props.onAddNote} /> : null}
          <ul className="mt-2 space-y-2">
            {props.notes.map((note) => (
              <li key={note.id} className="rounded border border-border bg-muted/30 p-2" data-testid="internal-note">
                <p className="whitespace-pre-wrap text-xs text-foreground">{note.body}</p>
                <p className="mt-1 text-[10px] text-muted-foreground">
                  {(note.author?.displayName ?? note.author?.email ?? 'Someone') +
                    ' · ' +
                    new Date(note.createdAt).toLocaleString()}
                </p>
              </li>
            ))}
            {props.notes.length === 0 && !props.loading ? (
              <li className="text-[11px] text-muted-foreground">No notes yet.</li>
            ) : null}
          </ul>
        </section>

        <section>
          <h3 className="mb-1.5 text-xs font-semibold text-foreground">Activity</h3>
          <ul className="space-y-1.5">
            {props.activity.map((entry) => (
              <li key={entry.id} className="flex gap-2 text-[11px]" data-testid="activity-entry">
                <span aria-hidden className="mt-1 h-1.5 w-1.5 shrink-0 rounded-full bg-border" />
                <span className="min-w-0">
                  <span className="block text-foreground">{entry.summary}</span>
                  <span className="text-muted-foreground">
                    {(entry.actor?.displayName ?? entry.actor?.email ?? 'System') +
                      ' · ' +
                      new Date(entry.occurredAt).toLocaleString()}
                  </span>
                </span>
              </li>
            ))}
            {props.activity.length === 0 && !props.loading ? (
              <li className="text-[11px] text-muted-foreground">Nothing recorded yet.</li>
            ) : null}
          </ul>
        </section>

        {props.loading ? (
          <div className="flex justify-center py-2">
            <Spinner className="h-4 w-4" />
          </div>
        ) : null}
      </div>
    </aside>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-baseline justify-between gap-2">
      <dt className="shrink-0 text-muted-foreground">{label}</dt>
      <dd className="truncate text-right text-foreground">{value}</dd>
    </div>
  );
}

function AddTag({
  allTags,
  current,
  onAdd,
}: {
  allTags: ContactTagView[];
  current: ContactTagView[];
  onAdd: (tagId: string) => void;
}) {
  const available = allTags.filter((tag) => !current.some((assigned) => assigned.id === tag.id));
  if (available.length === 0) return null;
  return (
    <div className="mt-1.5">
      <label className="sr-only" htmlFor="add-tag">
        Add tag
      </label>
      <select
        id="add-tag"
        value=""
        onChange={(event) => {
          if (event.target.value) onAdd(event.target.value);
        }}
        className="h-7 w-full rounded border border-input bg-background px-1 text-[11px]"
      >
        <option value="">+ Add tag…</option>
        {available.map((tag) => (
          <option key={tag.id} value={tag.id}>
            {tag.name}
          </option>
        ))}
      </select>
    </div>
  );
}

function AddNote({ onAddNote }: { onAddNote: (body: string) => Promise<void> }) {
  const [body, setBody] = React.useState('');
  const [saving, setSaving] = React.useState(false);

  async function submit() {
    const text = body.trim();
    if (!text || saving) return;
    setSaving(true);
    try {
      await onAddNote(text);
      setBody('');
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="space-y-1">
      <Textarea
        rows={2}
        value={body}
        onChange={(event) => setBody(event.target.value)}
        placeholder="Add an internal note…"
        aria-label="Internal note"
        className="min-h-[52px] text-xs"
      />
      <Button type="button" size="sm" onClick={submit} disabled={saving || !body.trim()}>
        {saving ? <Spinner className="h-3 w-3" /> : <Plus className="h-3 w-3" />}
        Add note
      </Button>
    </div>
  );
}
