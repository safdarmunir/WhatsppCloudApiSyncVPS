'use client';

import * as React from 'react';
import Link from 'next/link';
import { MoreVertical, Plus, RefreshCw, UsersRound } from 'lucide-react';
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
  Input,
  Label,
  Spinner,
  cn,
} from '@cloudvision/ui';
import type { TeamMemberSummary, TeamStatsSummary, WorkspaceSummary } from '@cloudvision/shared';
// Runtime value imported from the isolated `roles` subpath, never the main
// barrel — the barrel re-exports Node-only modules (session-token,
// password) that break the Next.js webpack build for client components.
// See apps/web/src/lib/phone.ts's own comment for the same gotcha.
import { MEMBERSHIP_ROLES, type MembershipRole } from '@cloudvision/shared/roles';
import { E164_REGEX, normalizeE164Input } from '@/lib/phone';

export interface TeamClientProps {
  initialMembers: TeamMemberSummary[];
  initialStats: TeamStatsSummary;
  workspaces: WorkspaceSummary[];
  currentUserId: string;
  currentCompanyId: string;
  canManage: boolean;
}

async function fetchJson<T>(path: string): Promise<T> {
  const res = await fetch(`/api/backend${path}`);
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { message?: string } | null;
    throw new Error(body?.message ?? 'Request failed.');
  }
  return (await res.json()) as T;
}

async function postJson<T>(path: string, method: 'POST' | 'PATCH' | 'DELETE' = 'POST', body?: unknown): Promise<T> {
  const res = await fetch(`/api/backend${path}`, {
    method,
    ...(body !== undefined
      ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
      : {}),
  });
  const json = (await res.json().catch(() => null)) as (T & { message?: string }) | null;
  if (!res.ok) {
    throw new Error(json?.message ?? 'Request failed.');
  }
  return json as T;
}

function memberLabel(member: { displayName: string | null; email: string }): string {
  return member.displayName ?? member.email;
}

function shortId(id: string): string {
  return id.slice(0, 8);
}

function roleLabel(role: MembershipRole): string {
  return role.replace(/_/g, ' ');
}

export function TeamClient({
  initialMembers,
  initialStats,
  workspaces,
  currentUserId,
  currentCompanyId,
  canManage,
}: TeamClientProps) {
  const [members, setMembers] = React.useState(initialMembers);
  const [stats, setStats] = React.useState(initialStats);
  const [loading, setLoading] = React.useState(false);
  const [loadError, setLoadError] = React.useState<string | null>(null);
  const [actionError, setActionError] = React.useState<string | null>(null);
  const [editing, setEditing] = React.useState<TeamMemberSummary | null>(null);
  const [pendingRemove, setPendingRemove] = React.useState<TeamMemberSummary | null>(null);
  const [removing, setRemoving] = React.useState(false);

  const refresh = React.useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const [membersData, statsData] = await Promise.all([
        fetchJson<{ members: TeamMemberSummary[] }>('/team/members'),
        fetchJson<TeamStatsSummary>('/team/stats'),
      ]);
      setMembers(membersData.members);
      setStats(statsData);
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : 'Failed to load the team.');
    } finally {
      setLoading(false);
    }
  }, []);

  async function handleSuspend(member: TeamMemberSummary) {
    setActionError(null);
    try {
      await postJson(`/team/members/${member.userId}/suspend`, 'POST');
      await refresh();
    } catch (error) {
      setActionError(error instanceof Error ? error.message : 'Failed to suspend this member.');
    }
  }

  async function handleReactivate(member: TeamMemberSummary) {
    setActionError(null);
    try {
      await postJson(`/team/members/${member.userId}/reactivate`, 'POST');
      await refresh();
    } catch (error) {
      setActionError(error instanceof Error ? error.message : 'Failed to reactivate this member.');
    }
  }

  async function handleConfirmRemove() {
    if (!pendingRemove) return;
    setRemoving(true);
    setActionError(null);
    try {
      await postJson(`/team/members/${pendingRemove.userId}/workspaces/${currentCompanyId}`, 'DELETE');
      setPendingRemove(null);
      await refresh();
    } catch (error) {
      setActionError(error instanceof Error ? error.message : 'Failed to remove this member from the workspace.');
    } finally {
      setRemoving(false);
    }
  }

  const statTiles = [
    { label: 'Total Members', value: stats.totalMembers },
    { label: 'Last 30d Team Members', value: stats.last30DaysMembers },
    { label: 'Total Workspaces', value: stats.totalWorkspaces },
  ];

  const header = (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-xl font-semibold text-foreground">Team</h2>
        <div className="flex gap-2">
          <Button type="button" variant="outline" size="sm" onClick={refresh} disabled={loading}>
            <RefreshCw className={cn('h-4 w-4', loading && 'animate-spin')} />
            Refresh
          </Button>
          {canManage ? (
            <Link href="/team/create">
              <Button type="button">
                <Plus className="h-4 w-4" />
                Create Member
              </Button>
            </Link>
          ) : null}
        </div>
      </div>
      <div className="grid gap-4 sm:grid-cols-3">
        {statTiles.map((tile) => (
          <Card key={tile.label}>
            <CardContent className="p-4">
              <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{tile.label}</p>
              <p className="mt-1 text-2xl font-semibold text-foreground">{tile.value}</p>
            </CardContent>
          </Card>
        ))}
      </div>
      {loadError ? <Alert>{loadError}</Alert> : null}
      {actionError ? <Alert>{actionError}</Alert> : null}
    </div>
  );

  const removeDialog = pendingRemove ? (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
      <Card className="w-full max-w-sm">
        <CardHeader>
          <CardTitle>Remove from this workspace?</CardTitle>
          <p className="text-sm text-muted-foreground">
            {memberLabel(pendingRemove)} will lose access to this workspace. Their account and any other
            workspace memberships are not affected. This can be undone by adding them back later.
          </p>
        </CardHeader>
        <CardFooter className="flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={() => setPendingRemove(null)} disabled={removing}>
            Cancel
          </Button>
          <Button type="button" variant="destructive" onClick={handleConfirmRemove} disabled={removing}>
            {removing ? 'Removing…' : 'Remove from workspace'}
          </Button>
        </CardFooter>
      </Card>
    </div>
  ) : null;

  if (members.length === 0 && !loading) {
    return (
      <div className="space-y-4">
        {header}
        <EmptyState
          icon={<UsersRound className="h-8 w-8" />}
          title="No team members yet"
          description={canManage ? 'Create your first team member to get started.' : undefined}
          action={
            canManage ? (
              <Link href="/team/create">
                <Button type="button">
                  <Plus className="h-4 w-4" />
                  Create Member
                </Button>
              </Link>
            ) : undefined
          }
        />
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {header}
      {removeDialog}
      {editing ? (
        <EditMemberDialog
          member={editing}
          workspaces={workspaces}
          onClose={() => setEditing(null)}
          onSaved={async () => {
            setEditing(null);
            await refresh();
          }}
        />
      ) : null}

      <div className="overflow-hidden rounded-xl border border-border">
        {loading && members.length === 0 ? (
          <div className="flex justify-center py-12">
            <Spinner />
          </div>
        ) : (
          <table className="w-full text-sm">
            <thead className="bg-muted/50 text-left text-xs uppercase text-muted-foreground">
              <tr>
                <th className="px-4 py-2 font-medium">ID</th>
                <th className="px-4 py-2 font-medium">User</th>
                <th className="px-4 py-2 font-medium">Workspaces</th>
                <th className="px-4 py-2 font-medium">Status</th>
                {canManage ? <th className="px-4 py-2 font-medium">Actions</th> : null}
              </tr>
            </thead>
            <tbody>
              {members.map((member) => (
                <tr key={member.userId} className="border-t border-border align-top">
                  <td className="px-4 py-3 font-mono text-xs text-muted-foreground" title={member.userId}>
                    {shortId(member.userId)}
                  </td>
                  <td className="px-4 py-3">
                    <p className="font-medium text-foreground">{memberLabel(member)}</p>
                    <p className="text-xs text-muted-foreground">{member.email}</p>
                    {member.phone ? <p className="text-xs text-muted-foreground">{member.phone}</p> : null}
                    <p className="mt-0.5 text-xs text-muted-foreground">{roleLabel(member.role)}</p>
                  </td>
                  <td className="px-4 py-3">
                    <div className="flex flex-wrap gap-1">
                      {member.workspaces.length === 0 ? (
                        <span className="text-xs text-muted-foreground">—</span>
                      ) : (
                        member.workspaces.map((workspace) => (
                          <Badge key={workspace.companyId} variant="neutral">
                            {workspace.companyName}
                          </Badge>
                        ))
                      )}
                    </div>
                  </td>
                  <td className="px-4 py-3">
                    <Badge variant={member.status === 'ACTIVE' ? 'success' : 'danger'}>{member.status}</Badge>
                  </td>
                  {canManage ? (
                    <td className="px-4 py-3">
                      <TeamMemberMenu
                        member={member}
                        isSelf={member.userId === currentUserId}
                        onEdit={() => setEditing(member)}
                        onSuspend={() => handleSuspend(member)}
                        onReactivate={() => handleReactivate(member)}
                        onRemove={() => setPendingRemove(member)}
                      />
                    </td>
                  ) : null}
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}

interface TeamMemberMenuProps {
  member: TeamMemberSummary;
  isSelf: boolean;
  onEdit: () => void;
  onSuspend: () => void;
  onReactivate: () => void;
  onRemove: () => void;
}

/** Same self-contained dropdown pattern as ConversationMenu/AssigneeControl in the Inbox (Step 6) — kept consistent rather than introducing a new interaction style. */
function TeamMemberMenu({ member, isSelf, onEdit, onSuspend, onReactivate, onRemove }: TeamMemberMenuProps) {
  const [open, setOpen] = React.useState(false);
  const ref = React.useRef<HTMLDivElement>(null);

  React.useEffect(() => {
    if (!open) return;
    function handleClickOutside(event: MouseEvent) {
      if (ref.current && !ref.current.contains(event.target as Node)) setOpen(false);
    }
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [open]);

  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        aria-label="Member actions"
        onClick={() => setOpen((value) => !value)}
        className="flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground hover:bg-muted"
      >
        <MoreVertical className="h-4 w-4" />
      </button>
      {open ? (
        <div className="absolute right-0 z-10 mt-1 min-w-52 rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-lg">
          <button
            type="button"
            onClick={() => {
              setOpen(false);
              onEdit();
            }}
            className="flex w-full items-center gap-2 rounded-md px-3 py-2 text-left text-sm hover:bg-muted"
          >
            Edit member
          </button>
          {member.status === 'ACTIVE' ? (
            <button
              type="button"
              disabled={isSelf}
              title={isSelf ? "You cannot suspend your own membership." : undefined}
              onClick={() => {
                setOpen(false);
                onSuspend();
              }}
              className="flex w-full items-center gap-2 rounded-md px-3 py-2 text-left text-sm hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
            >
              Suspend
            </button>
          ) : (
            <button
              type="button"
              onClick={() => {
                setOpen(false);
                onReactivate();
              }}
              className="flex w-full items-center gap-2 rounded-md px-3 py-2 text-left text-sm hover:bg-muted"
            >
              Reactivate
            </button>
          )}
          <button
            type="button"
            disabled={isSelf}
            title={isSelf ? 'You cannot remove your own workspace membership.' : undefined}
            onClick={() => {
              setOpen(false);
              onRemove();
            }}
            className="flex w-full items-center gap-2 rounded-md px-3 py-2 text-left text-sm text-destructive hover:bg-destructive/10 disabled:cursor-not-allowed disabled:opacity-50"
          >
            Remove from this workspace
          </button>
        </div>
      ) : null}
    </div>
  );
}

interface EditMemberDialogProps {
  member: TeamMemberSummary;
  workspaces: WorkspaceSummary[];
  onClose: () => void;
  onSaved: () => void;
}

function EditMemberDialog({ member, workspaces, onClose, onSaved }: EditMemberDialogProps) {
  const [displayName, setDisplayName] = React.useState(member.displayName ?? '');
  const [phone, setPhone] = React.useState(member.phone ?? '');
  const [role, setRole] = React.useState<MembershipRole>(member.role);
  const memberWorkspaceIds = new Set(member.workspaces.map((w) => w.companyId));
  const grantableWorkspaces = workspaces.filter((w) => !memberWorkspaceIds.has(w.companyId));
  const [addWorkspaceIds, setAddWorkspaceIds] = React.useState<string[]>([]);
  const [saving, setSaving] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  const normalizedPhone = phone.trim() ? normalizeE164Input(phone) : '';
  const phoneValid = !phone.trim() || E164_REGEX.test(normalizedPhone);

  function toggleWorkspace(companyId: string) {
    setAddWorkspaceIds((prev) =>
      prev.includes(companyId) ? prev.filter((id) => id !== companyId) : [...prev, companyId],
    );
  }

  async function handleSave() {
    if (!phoneValid) {
      setError('Enter a valid phone number in E.164 format, e.g. +15551234567.');
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const res = await fetch(`/api/backend/team/members/${member.userId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          displayName: displayName.trim() || undefined,
          phone: phone.trim() ? normalizedPhone : null,
          role,
          ...(addWorkspaceIds.length > 0 ? { addWorkspaceIds } : {}),
        }),
      });
      const json = (await res.json().catch(() => null)) as { message?: string } | null;
      if (!res.ok) {
        throw new Error(json?.message ?? 'Failed to update this member.');
      }
      onSaved();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update this member.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
      <Card className="w-full max-w-md">
        <CardHeader>
          <CardTitle>Edit {memberLabel(member)}</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          {error ? <Alert>{error}</Alert> : null}
          <div className="space-y-1.5">
            <Label htmlFor="edit-display-name">Full name</Label>
            <Input id="edit-display-name" value={displayName} onChange={(e) => setDisplayName(e.target.value)} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="edit-phone">Mobile number (optional)</Label>
            <Input
              id="edit-phone"
              placeholder="+15551234567"
              value={phone}
              onChange={(e) => setPhone(e.target.value)}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="edit-role">Role in this workspace</Label>
            <select
              id="edit-role"
              className="flex h-9 w-full rounded-md border border-border bg-background px-3 text-sm shadow-sm"
              value={role}
              onChange={(e) => setRole(e.target.value as MembershipRole)}
            >
              {MEMBERSHIP_ROLES.filter((r) => r !== 'PLATFORM_OWNER').map((r) => (
                <option key={r} value={r}>
                  {roleLabel(r)}
                </option>
              ))}
            </select>
          </div>
          {grantableWorkspaces.length > 0 ? (
            <div className="space-y-1.5">
              <Label>Grant additional workspaces (optional)</Label>
              <div className="space-y-1 rounded-md border border-border p-2">
                {grantableWorkspaces.map((workspace) => (
                  <label key={workspace.companyId} className="flex items-center gap-2 text-sm">
                    <input
                      type="checkbox"
                      checked={addWorkspaceIds.includes(workspace.companyId)}
                      onChange={() => toggleWorkspace(workspace.companyId)}
                    />
                    {workspace.companyName}
                  </label>
                ))}
              </div>
            </div>
          ) : null}
        </CardContent>
        <CardFooter className="flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={onClose} disabled={saving}>
            Cancel
          </Button>
          <Button type="button" onClick={handleSave} disabled={saving}>
            {saving ? 'Saving…' : 'Save changes'}
          </Button>
        </CardFooter>
      </Card>
    </div>
  );
}
