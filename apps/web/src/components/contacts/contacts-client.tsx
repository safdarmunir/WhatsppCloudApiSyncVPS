'use client';

import * as React from 'react';
import Link from 'next/link';
import { FileUp, Pencil, Search, Trash2, UserPlus, Users } from 'lucide-react';
import {
  ActionMenu,
  Alert,
  Badge,
  Button,
  Card,
  CardContent,
  CardFooter,
  CardHeader,
  CardTitle,
  EmptyState,
  Input,
  Label,
  Spinner,
  Textarea,
  type ActionMenuItem,
} from '@cloudvision/ui';
import type {
  ContactListResult,
  ContactSummary,
  ContactUsageSummary,
  GroupSummary,
} from '@cloudvision/shared';
import { isValidE164, normalizeE164Input } from '@/lib/phone';
import { ContactUsageMeter } from './contact-usage-meter';

export interface ContactsClientProps {
  initial: ContactListResult;
  initialGroups: GroupSummary[];
  /** Null when the usage read failed — the meter is simply not rendered. */
  initialUsage: ContactUsageSummary | null;
  canManage: boolean;
}

type CreateState = { kind: 'idle' } | { kind: 'error'; message: string } | { kind: 'success'; message: string };

async function fetchContacts(
  search: string,
  groupId: string,
  page: number,
  pageSize: number,
): Promise<ContactListResult> {
  const params = new URLSearchParams({ page: String(page), pageSize: String(pageSize) });
  if (search.trim()) params.set('search', search.trim());
  if (groupId) params.set('groupId', groupId);
  const res = await fetch(`/api/backend/contacts?${params.toString()}`);
  if (!res.ok) throw new Error('Failed to load contacts.');
  return (await res.json()) as ContactListResult;
}

function formatDate(value: string | null): string {
  return value ? new Date(value).toLocaleString() : '—';
}

function ContactAvatar({ contact }: { contact: ContactSummary }) {
  const [failed, setFailed] = React.useState(false);
  const initial = (contact.displayName ?? contact.waId).trim().charAt(0).toUpperCase() || '#';

  if (contact.pictureUrl && !failed) {
    return (
      <img
        src={contact.pictureUrl}
        alt=""
        className="h-8 w-8 shrink-0 rounded-full object-cover"
        onError={() => setFailed(true)}
      />
    );
  }

  return (
    <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-muted text-xs font-medium text-muted-foreground">
      {initial}
    </span>
  );
}

export function ContactsClient({ initial, initialGroups, initialUsage, canManage }: ContactsClientProps) {
  const [result, setResult] = React.useState(initial);
  const [usage, setUsage] = React.useState(initialUsage);
  const [groups] = React.useState(initialGroups);
  const [search, setSearch] = React.useState('');
  const [groupId, setGroupId] = React.useState('');
  const [page, setPage] = React.useState(1);
  const [loading, setLoading] = React.useState(false);
  const [showCreate, setShowCreate] = React.useState(false);
  const [editingContact, setEditingContact] = React.useState<ContactSummary | null>(null);
  const [pendingDelete, setPendingDelete] = React.useState<ContactSummary | null>(null);
  const [deleting, setDeleting] = React.useState(false);
  const [deleteError, setDeleteError] = React.useState<string | null>(null);

  const totalPages = Math.max(1, Math.ceil(result.total / result.pageSize));

  const reload = React.useCallback(async (nextSearch: string, nextGroupId: string, nextPage: number) => {
    setLoading(true);
    try {
      const data = await fetchContacts(nextSearch, nextGroupId, nextPage, 20);
      setResult(data);
    } catch {
      // Keep showing the last good page; the list simply won't update.
    } finally {
      setLoading(false);
    }
  }, []);

  // Debounced search — resets to page 1 whenever the query changes.
  React.useEffect(() => {
    const handle = setTimeout(() => {
      setPage(1);
      void reload(search, groupId, 1);
    }, 350);
    return () => clearTimeout(handle);
  }, [search, groupId]);

  function goToPage(next: number) {
    setPage(next);
    void reload(search, groupId, next);
  }

  /** Moves the usage meter by `delta` without a refetch; `remaining` stays floored at 0. */
  const shiftUsage = React.useCallback((delta: number) => {
    setUsage((prev) => {
      if (!prev) return prev;
      const used = Math.max(0, prev.used + delta);
      return {
        used,
        limit: prev.limit,
        remaining: prev.limit === null ? null : Math.max(0, prev.limit - used),
      };
    });
  }, []);

  function handleCreated(contact: ContactSummary) {
    setShowCreate(false);
    setResult((prev) => ({ ...prev, contacts: [contact, ...prev.contacts], total: prev.total + 1 }));
    shiftUsage(1);
  }

  function handleUpdated(contact: ContactSummary) {
    setEditingContact(null);
    setResult((prev) => ({
      ...prev,
      contacts: prev.contacts.map((c) => (c.id === contact.id ? contact : c)),
    }));
  }

  async function confirmDelete() {
    if (!pendingDelete || deleting) return;
    const contact = pendingDelete;
    setDeleting(true);
    setDeleteError(null);
    try {
      const res = await fetch(`/api/backend/contacts/${contact.id}`, { method: 'DELETE' });
      const json = (await res.json().catch(() => null)) as { message?: string } | null;
      if (!res.ok) {
        throw new Error(json?.message ?? 'Failed to delete this contact.');
      }
      setResult((prev) => ({
        ...prev,
        contacts: prev.contacts.filter((c) => c.id !== contact.id),
        total: Math.max(0, prev.total - 1),
      }));
      shiftUsage(-1);
      setPendingDelete(null);
    } catch (error) {
      setDeleteError(error instanceof Error ? error.message : 'Failed to delete this contact.');
    } finally {
      setDeleting(false);
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-2">
          <div>
            <h2 className="text-xl font-semibold text-foreground">Contacts</h2>
            <p className="text-sm text-muted-foreground">
              Everyone who has messaged this workspace, plus anyone added manually or imported.
            </p>
          </div>
          {usage ? <ContactUsageMeter usage={usage} /> : null}
        </div>
        {canManage ? (
          <div className="flex gap-2">
            <Link href="/contacts/import">
              <Button type="button" variant="outline">
                <FileUp className="h-4 w-4" />
                Import contacts
              </Button>
            </Link>
            <Button type="button" onClick={() => setShowCreate((v) => !v)}>
              <UserPlus className="h-4 w-4" />
              Add contact
            </Button>
          </div>
        ) : null}
      </div>

      {showCreate ? (
        <CreateContactCard onCreated={handleCreated} onClose={() => setShowCreate(false)} />
      ) : null}

      <div className="flex flex-wrap gap-3">
        <div className="relative max-w-sm flex-1">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder="Search by name or number…"
            className="pl-9"
            autoComplete="off"
          />
        </div>
        {groups.length > 0 ? (
          <select
            className="flex h-9 w-56 rounded-md border border-border bg-background px-3 text-sm shadow-sm"
            value={groupId}
            onChange={(event) => setGroupId(event.target.value)}
          >
            <option value="">All groups</option>
            {groups.map((group) => (
              <option key={group.id} value={group.id}>
                {group.name} ({group.contactCount})
              </option>
            ))}
          </select>
        ) : null}
      </div>

      {result.contacts.length === 0 && !loading ? (
        <EmptyState
          icon={<Users className="h-8 w-8" />}
          title={search || groupId ? 'No contacts match your filters' : 'No contacts yet'}
          description={
            search || groupId
              ? 'Try a different name, number, or group.'
              : 'Contacts appear here automatically once someone messages this workspace, or add/import them manually.'
          }
        />
      ) : (
        <div className="overflow-hidden rounded-xl border border-border">
          <table className="w-full text-sm">
            <thead className="bg-muted/50 text-left text-xs uppercase text-muted-foreground">
              <tr>
                <th className="px-4 py-2 font-medium">Name</th>
                <th className="px-4 py-2 font-medium">WhatsApp number</th>
                <th className="px-4 py-2 font-medium">Email</th>
                <th className="px-4 py-2 font-medium">Company</th>
                <th className="px-4 py-2 font-medium">Tags</th>
                <th className="px-4 py-2 font-medium">Window</th>
                <th className="px-4 py-2 font-medium">Last message</th>
                {canManage ? <th className="px-4 py-2 font-medium">Actions</th> : null}
              </tr>
            </thead>
            <tbody>
              {result.contacts.map((contact) => {
                const actionItems: ActionMenuItem[] = [
                  {
                    key: 'edit',
                    label: 'Edit contact',
                    icon: Pencil,
                    onClick: () => setEditingContact(contact),
                  },
                  {
                    key: 'delete',
                    label: 'Delete contact',
                    icon: Trash2,
                    destructive: true,
                    onClick: () => {
                      setDeleteError(null);
                      setPendingDelete(contact);
                    },
                  },
                ];
                return (
                <tr key={contact.id} className="border-t border-border">
                  <td className="px-4 py-2 font-medium text-foreground">
                    <Link
                      href={`/contacts/${contact.id}`}
                      className="flex items-center gap-2 hover:underline"
                    >
                      <ContactAvatar contact={contact} />
                      <span>{contact.displayName ?? '—'}</span>
                    </Link>
                  </td>
                  <td className="px-4 py-2 font-mono text-muted-foreground">+{contact.waId}</td>
                  <td className="px-4 py-2 text-muted-foreground">{contact.email ?? '—'}</td>
                  <td className="px-4 py-2 text-muted-foreground">
                    {contact.companyName ?? '—'}
                    {contact.city ? `, ${contact.city}` : ''}
                  </td>
                  <td className="px-4 py-2">
                    <div className="flex flex-wrap gap-1">
                      {contact.tags.length === 0 ? (
                        <span className="text-muted-foreground">—</span>
                      ) : (
                        contact.tags.map((tag) => (
                          <Badge key={tag} variant="neutral">
                            {tag}
                          </Badge>
                        ))
                      )}
                    </div>
                  </td>
                  <td className="px-4 py-2">
                    {contact.customerServiceWindowOpen ? (
                      <Badge variant="success">Open</Badge>
                    ) : (
                      <Badge variant="neutral">Closed</Badge>
                    )}
                  </td>
                  {/* toLocaleString() renders the server's (UTC, container) timezone during SSR but the
                      browser's local timezone on hydration — an unavoidable, cosmetic-only mismatch for a
                      locale-formatted date. suppressHydrationWarning keeps React from discarding/rebuilding
                      this row (which was breaking the name Link's click handling) over that one text node. */}
                  <td className="px-4 py-2 text-muted-foreground" suppressHydrationWarning>
                    {formatDate(contact.lastMessageAt)}
                  </td>
                  {canManage ? (
                    <td className="px-4 py-2">
                      <ActionMenu items={actionItems} label={`Actions for ${contact.displayName ?? contact.waId}`} />
                    </td>
                  ) : null}
                </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {loading ? (
        <div className="flex justify-center py-2">
          <Spinner />
        </div>
      ) : null}

      {result.total > result.pageSize ? (
        <div className="flex items-center justify-between text-sm text-muted-foreground">
          <span>
            Page {page} of {totalPages} — {result.total} contact{result.total === 1 ? '' : 's'}
          </span>
          <div className="flex gap-2">
            <Button type="button" variant="outline" size="sm" disabled={page <= 1 || loading} onClick={() => goToPage(page - 1)}>
              Previous
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={page >= totalPages || loading}
              onClick={() => goToPage(page + 1)}
            >
              Next
            </Button>
          </div>
        </div>
      ) : null}

      {editingContact ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <EditContactCard
            contact={editingContact}
            onUpdated={handleUpdated}
            onClose={() => setEditingContact(null)}
          />
        </div>
      ) : null}

      {pendingDelete ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <Card className="w-full max-w-sm">
            <CardHeader>
              <CardTitle>
                Delete contact &quot;{pendingDelete.displayName ?? `+${pendingDelete.waId}`}&quot;?
              </CardTitle>
              <p className="text-sm text-muted-foreground">
                {pendingDelete.displayName ? `+${pendingDelete.waId} — ` : ''}
                This action cannot be undone.
              </p>
            </CardHeader>
            <CardContent>{deleteError ? <Alert>{deleteError}</Alert> : null}</CardContent>
            <CardFooter className="flex justify-end gap-2">
              <Button
                type="button"
                variant="ghost"
                onClick={() => setPendingDelete(null)}
                disabled={deleting}
              >
                Cancel
              </Button>
              <Button type="button" variant="destructive" onClick={confirmDelete} disabled={deleting}>
                {deleting ? 'Deleting…' : 'Delete'}
              </Button>
            </CardFooter>
          </Card>
        </div>
      ) : null}
    </div>
  );
}

interface CreateContactCardProps {
  onCreated: (contact: ContactSummary) => void;
  onClose: () => void;
}

function CreateContactCard({ onCreated, onClose }: CreateContactCardProps) {
  const [name, setName] = React.useState('');
  const [waId, setWaId] = React.useState('');
  const [email, setEmail] = React.useState('');
  const [picture, setPicture] = React.useState('');
  const [company, setCompany] = React.useState('');
  const [city, setCity] = React.useState('');
  const [tags, setTags] = React.useState('');
  const [notes, setNotes] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const [state, setState] = React.useState<CreateState>({ kind: 'idle' });

  const normalizedWaId = normalizeE164Input(waId);
  const canSubmit = name.trim().length > 0 && isValidE164(normalizedWaId);

  async function handleSubmit() {
    setBusy(true);
    setState({ kind: 'idle' });
    try {
      const res = await fetch('/api/backend/contacts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: name.trim(),
          waId: normalizedWaId,
          email: email.trim() || undefined,
          picture: picture.trim() || undefined,
          company: company.trim() || undefined,
          city: city.trim() || undefined,
          tags: tags
            .split(',')
            .map((tag) => tag.trim())
            .filter(Boolean),
          notes: notes.trim() || undefined,
        }),
      });
      const json = (await res.json().catch(() => null)) as
        | { contact?: ContactSummary; message?: string }
        | null;
      if (!res.ok || !json?.contact) {
        throw new Error(json?.message ?? 'Failed to create contact.');
      }
      onCreated(json.contact);
      setName('');
      setWaId('');
      setEmail('');
      setPicture('');
      setCompany('');
      setCity('');
      setTags('');
      setNotes('');
    } catch (error) {
      setState({ kind: 'error', message: error instanceof Error ? error.message : 'Failed to create contact.' });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Add contact</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        {state.kind === 'error' ? <Alert>{state.message}</Alert> : null}
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label htmlFor="contact-name">Name</Label>
            <Input id="contact-name" autoComplete="off" value={name} onChange={(e) => setName(e.target.value)} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="contact-wa-id">WhatsApp number (E.164)</Label>
            <Input
              id="contact-wa-id"
              autoComplete="off"
              placeholder="+15551234567"
              value={waId}
              onChange={(e) => setWaId(e.target.value)}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="contact-email">Email (optional)</Label>
            <Input
              id="contact-email"
              type="email"
              autoComplete="off"
              placeholder="jane@example.com"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="contact-picture">Picture URL (optional)</Label>
            <Input
              id="contact-picture"
              autoComplete="off"
              placeholder="https://…"
              value={picture}
              onChange={(e) => setPicture(e.target.value)}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="contact-company">Company (optional)</Label>
            <Input id="contact-company" autoComplete="off" value={company} onChange={(e) => setCompany(e.target.value)} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="contact-city">City (optional)</Label>
            <Input id="contact-city" autoComplete="off" value={city} onChange={(e) => setCity(e.target.value)} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="contact-tags">Tags (comma-separated, optional)</Label>
            <Input
              id="contact-tags"
              autoComplete="off"
              placeholder="vip, support"
              value={tags}
              onChange={(e) => setTags(e.target.value)}
            />
          </div>
          <div className="space-y-1.5 sm:col-span-2">
            <Label htmlFor="contact-notes">Notes (optional)</Label>
            <Textarea id="contact-notes" rows={2} value={notes} onChange={(e) => setNotes(e.target.value)} />
          </div>
        </div>
      </CardContent>
      <CardFooter className="flex gap-2">
        <Button type="button" onClick={handleSubmit} disabled={busy || !canSubmit}>
          {busy ? 'Saving…' : 'Save contact'}
        </Button>
        <Button type="button" variant="ghost" onClick={onClose} disabled={busy}>
          Cancel
        </Button>
      </CardFooter>
    </Card>
  );
}

export interface EditContactCardProps {
  contact: ContactSummary;
  onUpdated: (contact: ContactSummary) => void;
  onClose: () => void;
}

/**
 * Mirrors CreateContactCard's fields/layout — edits an existing contact via
 * PATCH instead of creating one via POST. Exported so the Contact Profile
 * page (contact-profile-client.tsx) can reuse this exact form instead of a
 * second edit implementation.
 */
export function EditContactCard({ contact, onUpdated, onClose }: EditContactCardProps) {
  const [name, setName] = React.useState(contact.displayName ?? '');
  const [waId, setWaId] = React.useState(`+${contact.waId}`);
  const [email, setEmail] = React.useState(contact.email ?? '');
  const [picture, setPicture] = React.useState(contact.pictureUrl ?? '');
  const [company, setCompany] = React.useState(contact.companyName ?? '');
  const [city, setCity] = React.useState(contact.city ?? '');
  const [tags, setTags] = React.useState(contact.tags.join(', '));
  const [notes, setNotes] = React.useState(contact.notes ?? '');
  const [busy, setBusy] = React.useState(false);
  const [state, setState] = React.useState<CreateState>({ kind: 'idle' });

  const normalizedWaId = normalizeE164Input(waId);
  const canSubmit = name.trim().length > 0 && isValidE164(normalizedWaId);

  async function handleSubmit() {
    setBusy(true);
    setState({ kind: 'idle' });
    try {
      const res = await fetch(`/api/backend/contacts/${contact.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: name.trim(),
          waId: normalizedWaId,
          email: email.trim() || null,
          picture: picture.trim() || null,
          company: company.trim() || null,
          city: city.trim() || null,
          tags: tags
            .split(',')
            .map((tag) => tag.trim())
            .filter(Boolean),
          notes: notes.trim() || null,
        }),
      });
      const json = (await res.json().catch(() => null)) as
        | { contact?: ContactSummary; message?: string }
        | null;
      if (!res.ok || !json?.contact) {
        throw new Error(json?.message ?? 'Failed to update contact.');
      }
      onUpdated(json.contact);
    } catch (error) {
      setState({ kind: 'error', message: error instanceof Error ? error.message : 'Failed to update contact.' });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card className="w-full max-w-2xl">
      <CardHeader>
        <CardTitle>Edit contact</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        {state.kind === 'error' ? <Alert>{state.message}</Alert> : null}
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label htmlFor="edit-contact-name">Name</Label>
            <Input id="edit-contact-name" autoComplete="off" value={name} onChange={(e) => setName(e.target.value)} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="edit-contact-wa-id">WhatsApp number (E.164)</Label>
            <Input
              id="edit-contact-wa-id"
              autoComplete="off"
              placeholder="+15551234567"
              value={waId}
              onChange={(e) => setWaId(e.target.value)}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="edit-contact-email">Email (optional)</Label>
            <Input
              id="edit-contact-email"
              type="email"
              autoComplete="off"
              placeholder="jane@example.com"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="edit-contact-picture">Picture URL (optional)</Label>
            <Input
              id="edit-contact-picture"
              autoComplete="off"
              placeholder="https://…"
              value={picture}
              onChange={(e) => setPicture(e.target.value)}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="edit-contact-company">Company (optional)</Label>
            <Input id="edit-contact-company" autoComplete="off" value={company} onChange={(e) => setCompany(e.target.value)} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="edit-contact-city">City (optional)</Label>
            <Input id="edit-contact-city" autoComplete="off" value={city} onChange={(e) => setCity(e.target.value)} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="edit-contact-tags">Tags (comma-separated, optional)</Label>
            <Input
              id="edit-contact-tags"
              autoComplete="off"
              placeholder="vip, support"
              value={tags}
              onChange={(e) => setTags(e.target.value)}
            />
          </div>
          <div className="space-y-1.5 sm:col-span-2">
            <Label htmlFor="edit-contact-notes">Notes (optional)</Label>
            <Textarea id="edit-contact-notes" rows={2} value={notes} onChange={(e) => setNotes(e.target.value)} />
          </div>
        </div>
      </CardContent>
      <CardFooter className="flex gap-2">
        <Button type="button" onClick={handleSubmit} disabled={busy || !canSubmit}>
          {busy ? 'Saving…' : 'Save changes'}
        </Button>
        <Button type="button" variant="ghost" onClick={onClose} disabled={busy}>
          Cancel
        </Button>
      </CardFooter>
    </Card>
  );
}
