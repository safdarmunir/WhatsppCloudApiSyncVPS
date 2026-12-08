'use client';

import * as React from 'react';
import Link from 'next/link';
import { ArrowLeft, Megaphone, MessageSquare, Pencil, Send } from 'lucide-react';
import {
  Alert,
  Badge,
  Button,
  Card,
  CardContent,
  CardFooter,
  CardHeader,
  CardTitle,
  EmptyState,
  Spinner,
  Textarea,
  cn,
} from '@cloudvision/ui';
import type { ContactCampaignHistoryResult, ContactSummary, MessageSummary } from '@cloudvision/shared';
import { EditContactCard } from './contacts-client';

export interface ContactProfileClientProps {
  initialContact: ContactSummary;
  campaignHistory: ContactCampaignHistoryResult;
  canManageContacts: boolean;
  canViewInbox: boolean;
  canReply: boolean;
}

function formatDate(value: string | null): string {
  return value ? new Date(value).toLocaleString() : '—';
}

function ProfileField({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="space-y-1">
      <p className="text-xs font-medium uppercase text-muted-foreground">{label}</p>
      <p className="text-sm text-foreground">{value ?? '—'}</p>
    </div>
  );
}

export function ContactProfileClient({
  initialContact,
  campaignHistory,
  canManageContacts,
  canViewInbox,
  canReply,
}: ContactProfileClientProps) {
  const [contact, setContact] = React.useState(initialContact);
  const [showEdit, setShowEdit] = React.useState(false);

  function handleUpdated(updated: ContactSummary) {
    setContact(updated);
    setShowEdit(false);
  }

  return (
    <div className="space-y-6">
      <div>
        <Link
          href="/contacts"
          className="mb-1 inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
        >
          <ArrowLeft className="h-3.5 w-3.5" />
          Back to Contacts
        </Link>
        <h2 className="text-xl font-semibold text-foreground">Contact Profile</h2>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>Contact Details</CardTitle>
        </CardHeader>
        <CardContent className="space-y-6">
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            <ProfileField label="Name" value={contact.displayName} />
            <ProfileField label="WhatsApp" value={`+${contact.waId}`} />
            <ProfileField label="Email" value={contact.email} />
            <ProfileField label="Company" value={contact.companyName} />
            <ProfileField label="City" value={contact.city} />
            <ProfileField
              label="Picture"
              value={
                contact.pictureUrl ? (
                  <img src={contact.pictureUrl} alt="" className="h-12 w-12 rounded-full object-cover" />
                ) : null
              }
            />
          </div>
          <ProfileField label="Notes" value={contact.notes} />

          <div className="space-y-1.5">
            <p className="text-xs font-medium uppercase text-muted-foreground">Tags</p>
            <div className="flex flex-wrap gap-1.5">
              {contact.tags.length === 0 ? (
                <span className="text-sm text-muted-foreground">—</span>
              ) : (
                contact.tags.map((tag) => (
                  <Badge key={tag} variant="neutral">
                    {tag}
                  </Badge>
                ))
              )}
            </div>
          </div>
        </CardContent>
        {canManageContacts ? (
          <CardFooter>
            <Button type="button" variant="outline" onClick={() => setShowEdit(true)}>
              <Pencil className="h-4 w-4" />
              Edit Contact
            </Button>
          </CardFooter>
        ) : null}
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Campaign History</CardTitle>
        </CardHeader>
        <CardContent>
          <CampaignHistoryTable history={campaignHistory} />
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Conversation</CardTitle>
        </CardHeader>
        <CardContent>
          {!canViewInbox ? (
            <p className="text-sm text-muted-foreground">You do not have permission to view conversations.</p>
          ) : (
            <ConversationPanel
              conversationId={contact.conversationId}
              contactName={contact.displayName ?? `+${contact.waId}`}
              replyWindowOpen={contact.customerServiceWindowOpen}
              canReply={canReply}
            />
          )}
        </CardContent>
      </Card>

      {showEdit ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <EditContactCard contact={contact} onUpdated={handleUpdated} onClose={() => setShowEdit(false)} />
        </div>
      ) : null}
    </div>
  );
}

function CampaignHistoryTable({ history }: { history: ContactCampaignHistoryResult }) {
  if (history.items.length === 0) {
    return (
      <EmptyState
        icon={<Megaphone className="h-8 w-8" />}
        title="No campaign history"
        description="This contact hasn't been targeted by any campaign yet."
      />
    );
  }

  return (
    <div className="overflow-x-auto rounded-xl border border-border">
      <table className="w-full text-sm">
        <thead className="bg-muted/50 text-left text-xs uppercase text-muted-foreground">
          <tr>
            <th className="px-4 py-2 font-medium">Campaign</th>
            <th className="px-4 py-2 font-medium">Status</th>
            <th className="px-4 py-2 font-medium">Sent</th>
            <th className="px-4 py-2 font-medium">Delivered</th>
            <th className="px-4 py-2 font-medium">Read</th>
            <th className="px-4 py-2 font-medium">Failure reason</th>
          </tr>
        </thead>
        <tbody>
          {history.items.map((item, index) => (
            <tr key={`${item.campaignId}-${index}`} className="border-t border-border">
              <td className="px-4 py-2 font-medium text-foreground">{item.campaignName}</td>
              <td className="px-4 py-2">
                <Badge variant="neutral">{item.recipientStatus}</Badge>
              </td>
              <td className="px-4 py-2 text-muted-foreground">{formatDate(item.sentAt)}</td>
              <td className="px-4 py-2 text-muted-foreground">{formatDate(item.deliveredAt)}</td>
              <td className="px-4 py-2 text-muted-foreground">{formatDate(item.readAt)}</td>
              <td className="px-4 py-2 text-muted-foreground">{item.failureReason ?? '—'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

type ThreadState =
  | { kind: 'idle' }
  | { kind: 'loading' }
  | { kind: 'error'; message: string }
  | { kind: 'ready'; messages: MessageSummary[] };

interface ConversationPanelProps {
  conversationId: string | null;
  contactName: string;
  replyWindowOpen: boolean;
  canReply: boolean;
}

function messageStatusVariant(status: MessageSummary['status']): 'success' | 'danger' | 'warning' | 'neutral' {
  if (status === 'READ') return 'success';
  if (status === 'FAILED') return 'danger';
  if (status === 'PENDING') return 'warning';
  return 'neutral';
}

/**
 * Focused, read-mostly conversation view for the Contact Profile — loads the
 * contact's existing conversation via GET /inbox/conversations/:id/messages
 * and replies via the existing POST .../reply endpoint. Deliberately not a
 * second messaging implementation: no polling, no image/audio composer, no
 * archive/assign controls — those stay in the full Inbox (InboxClient).
 */
function ConversationPanel({ conversationId, contactName, replyWindowOpen, canReply }: ConversationPanelProps) {
  const [thread, setThread] = React.useState<ThreadState>({ kind: 'idle' });
  const [replyBody, setReplyBody] = React.useState('');
  const [sending, setSending] = React.useState(false);
  const [sendError, setSendError] = React.useState<string | null>(null);

  const loadThread = React.useCallback(async (id: string) => {
    setThread({ kind: 'loading' });
    try {
      const res = await fetch(`/api/backend/inbox/conversations/${id}/messages`);
      const json = (await res.json().catch(() => null)) as
        | { messages?: MessageSummary[]; message?: string }
        | null;
      if (!res.ok) {
        throw new Error(json?.message ?? 'Failed to load messages.');
      }
      setThread({ kind: 'ready', messages: json?.messages ?? [] });
    } catch (error) {
      setThread({ kind: 'error', message: error instanceof Error ? error.message : 'Failed to load messages.' });
    }
  }, []);

  React.useEffect(() => {
    if (conversationId) void loadThread(conversationId);
  }, [conversationId, loadThread]);

  async function handleSend() {
    if (!conversationId || !replyBody.trim()) return;
    setSending(true);
    setSendError(null);
    try {
      const res = await fetch(`/api/backend/inbox/conversations/${conversationId}/reply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ body: replyBody.trim() }),
      });
      const json = (await res.json().catch(() => null)) as { message?: string } | null;
      if (!res.ok) {
        throw new Error(json?.message ?? 'Failed to send message.');
      }
      setReplyBody('');
      await loadThread(conversationId);
    } catch (error) {
      setSendError(error instanceof Error ? error.message : 'Failed to send message.');
    } finally {
      setSending(false);
    }
  }

  if (!conversationId) {
    return (
      <EmptyState
        icon={<MessageSquare className="h-8 w-8" />}
        title="No conversation yet"
        description={`${contactName} hasn't messaged this workspace yet, and no conversation has been started with them.`}
      />
    );
  }

  return (
    <div className="space-y-4">
      <div className="max-h-96 space-y-3 overflow-y-auto rounded-xl border border-border p-4">
        {thread.kind === 'loading' ? (
          <div className="flex justify-center py-8">
            <Spinner />
          </div>
        ) : null}
        {thread.kind === 'error' ? <Alert>{thread.message}</Alert> : null}
        {thread.kind === 'ready' && thread.messages.length === 0 ? (
          <p className="py-8 text-center text-sm text-muted-foreground">No messages yet.</p>
        ) : null}
        {thread.kind === 'ready'
          ? thread.messages.map((message) => (
              <div
                key={message.id}
                className={cn('flex flex-col gap-1', message.direction === 'OUTBOUND' ? 'items-end' : 'items-start')}
              >
                <span className="text-[10px] font-medium text-muted-foreground">
                  {message.direction === 'OUTBOUND' ? 'You' : contactName}
                </span>
                <div
                  className={cn(
                    'max-w-md overflow-hidden rounded-lg text-sm',
                    message.type === 'IMAGE' ? '' : 'px-3 py-2',
                    message.direction === 'OUTBOUND' ? 'bg-primary text-primary-foreground' : 'bg-muted text-foreground',
                  )}
                >
                  {message.type === 'IMAGE' ? (
                    <div className="flex flex-col gap-1">
                      <img
                        src={`/api/backend/inbox/messages/${message.id}/media`}
                        alt={message.caption ?? 'Image message'}
                        className="max-h-80 w-full object-cover"
                      />
                      {message.caption ? <p className="px-3 py-2">{message.caption}</p> : null}
                    </div>
                  ) : message.type === 'AUDIO' ? (
                    <audio controls src={`/api/backend/inbox/messages/${message.id}/media`} className="w-64" />
                  ) : (
                    (message.body ?? <span className="italic opacity-70">[no text content]</span>)
                  )}
                </div>
                <div className="flex items-center gap-2 text-[10px] text-muted-foreground">
                  <span>{new Date(message.createdAt).toLocaleString()}</span>
                  {message.direction === 'OUTBOUND' ? (
                    <Badge variant={messageStatusVariant(message.status)}>{message.status}</Badge>
                  ) : null}
                </div>
              </div>
            ))
          : null}
      </div>

      <div className="space-y-2">
        {sendError ? <Alert>{sendError}</Alert> : null}
        {!canReply ? (
          <p className="text-xs text-muted-foreground">You do not have permission to reply.</p>
        ) : !replyWindowOpen ? (
          <p className="text-xs text-muted-foreground">
            The 24-hour customer-service window is closed — send an approved template from the Templates page (or
            Inbox &gt; New message) to re-open this conversation.
          </p>
        ) : null}
        <div className="flex gap-2">
          <Textarea
            value={replyBody}
            onChange={(event) => setReplyBody(event.target.value)}
            placeholder="Type a reply…"
            rows={2}
            disabled={!canReply || !replyWindowOpen || sending}
            className="flex-1"
          />
          <Button
            type="button"
            onClick={() => void handleSend()}
            disabled={!canReply || !replyWindowOpen || sending || !replyBody.trim()}
          >
            <Send className="h-4 w-4" />
            {sending ? 'Sending…' : 'Send'}
          </Button>
        </div>
      </div>
    </div>
  );
}
