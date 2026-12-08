'use client';

import * as React from 'react';
import {
  Alert,
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
  Input,
  Label,
  Textarea,
} from '@cloudvision/ui';
import type { AdminWorkspaceListResult, AdminWorkspaceRow, PlanSummary, SubscriptionStatus } from '@cloudvision/shared';

type PendingAction =
  | { kind: 'verify-email'; row: AdminWorkspaceRow }
  | { kind: 'approve'; row: AdminWorkspaceRow }
  | { kind: 'reject'; row: AdminWorkspaceRow }
  | { kind: 'change-plan'; row: AdminWorkspaceRow; planCode: string }
  | { kind: 'suspend'; row: AdminWorkspaceRow }
  | { kind: 'reactivate'; row: AdminWorkspaceRow }
  | { kind: 'archive'; row: AdminWorkspaceRow }
  | { kind: 'restore'; row: AdminWorkspaceRow };

type StatusFilter = SubscriptionStatus | 'ARCHIVED' | '';

const STATUS_FILTERS: Array<{ value: StatusFilter; label: string }> = [
  { value: '', label: 'All statuses' },
  { value: 'PENDING_APPROVAL', label: 'Pending approval' },
  { value: 'ACTIVE', label: 'Active' },
  { value: 'SUSPENDED', label: 'Suspended' },
  { value: 'REJECTED', label: 'Rejected' },
  { value: 'ARCHIVED', label: 'Archived' },
];

function actionCopy(action: PendingAction, plans: PlanSummary[]): { title: string; description: string } {
  switch (action.kind) {
    case 'verify-email':
      return {
        title: 'Mark email verified?',
        description: `This marks ${action.row.ownerEmail} as verified and lets them continue their application.`,
      };
    case 'approve':
      return {
        title: 'Approve this application?',
        description: `${action.row.workspaceName} will gain dashboard access on the ${action.row.planName ?? 'selected'} plan.`,
      };
    case 'reject':
      return {
        title: 'Reject this application?',
        description: `${action.row.workspaceName} will be told their application was not approved, with the reason below.`,
      };
    case 'change-plan': {
      const plan = plans.find((p) => p.code === action.planCode);
      return {
        title: 'Change plan?',
        description: `Move ${action.row.workspaceName} to the ${plan?.name ?? action.planCode} plan.`,
      };
    }
    case 'suspend':
      return {
        title: 'Suspend workspace?',
        description: `${action.row.workspaceName} will lose access until reactivated.`,
      };
    case 'reactivate':
      return {
        title: 'Reactivate workspace?',
        description: `Restore access for ${action.row.workspaceName}.`,
      };
    case 'archive':
      return {
        title: 'Archive workspace?',
        description: `${action.row.workspaceName} (${action.row.ownerEmail}) will be hidden from the default admin lists. Nothing is deleted and you can restore it from the Archived filter.`,
      };
    case 'restore':
      return {
        title: 'Restore workspace?',
        description: `${action.row.workspaceName} will appear in the admin lists again.`,
      };
  }
}

function actionRequest(action: PendingAction, rejectReason: string): { path: string; body?: unknown } {
  switch (action.kind) {
    case 'verify-email':
      return { path: `/admin/users/${action.row.ownerUserId}/verify-email` };
    case 'approve':
      return { path: `/admin/workspaces/${action.row.companyId}/approve` };
    case 'reject':
      return { path: `/admin/workspaces/${action.row.companyId}/reject`, body: { reason: rejectReason } };
    case 'change-plan':
      return {
        path: `/admin/workspaces/${action.row.companyId}/change-plan`,
        body: { planCode: action.planCode },
      };
    case 'suspend':
      return { path: `/admin/workspaces/${action.row.companyId}/suspend` };
    case 'reactivate':
      return { path: `/admin/workspaces/${action.row.companyId}/reactivate` };
    case 'archive':
      return { path: `/admin/workspaces/${action.row.companyId}/archive` };
    case 'restore':
      return { path: `/admin/workspaces/${action.row.companyId}/restore` };
  }
}

function subscriptionBadgeVariant(status: string | null): 'success' | 'warning' | 'danger' | 'neutral' {
  if (status === 'ACTIVE' || status === 'TRIALING') return 'success';
  if (status === 'PENDING_APPROVAL' || status === 'PAST_DUE') return 'warning';
  if (status === 'SUSPENDED' || status === 'CANCELLED' || status === 'REJECTED') return 'danger';
  return 'neutral';
}

function formatDate(value: string | null): string {
  if (!value) return '—';
  return new Date(value).toLocaleDateString();
}

export function AdminDashboardClient({
  initialWorkspaces,
  plans,
}: {
  initialWorkspaces: AdminWorkspaceListResult;
  plans: PlanSummary[];
}) {
  const [result, setResult] = React.useState(initialWorkspaces);
  const [search, setSearch] = React.useState('');
  const [statusFilter, setStatusFilter] = React.useState<StatusFilter>('');
  const [page, setPage] = React.useState(1);
  const [loading, setLoading] = React.useState(false);
  const [selectedPlan, setSelectedPlan] = React.useState<Record<string, string>>({});
  const [pending, setPending] = React.useState<PendingAction | null>(null);
  const [rejectReason, setRejectReason] = React.useState('');
  const [submitting, setSubmitting] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  const loadPage = React.useCallback(async (nextPage: number, nextSearch: string, nextStatus: StatusFilter) => {
    setLoading(true);
    try {
      const params = new URLSearchParams({ page: String(nextPage), pageSize: '20' });
      if (nextSearch.trim()) params.set('search', nextSearch.trim());
      if (nextStatus === 'ARCHIVED') params.set('archived', 'only');
      else if (nextStatus) params.set('status', nextStatus);
      const res = await fetch(`/api/backend/admin/workspaces?${params.toString()}`);
      if (res.ok) {
        setResult((await res.json()) as AdminWorkspaceListResult);
      }
    } finally {
      setLoading(false);
    }
  }, []);

  function handleSearchSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setPage(1);
    void loadPage(1, search, statusFilter);
  }

  function handleStatusFilterChange(value: StatusFilter) {
    setStatusFilter(value);
    setPage(1);
    void loadPage(1, search, value);
  }

  function goToPage(nextPage: number) {
    setPage(nextPage);
    void loadPage(nextPage, search, statusFilter);
  }

  function openAction(action: PendingAction) {
    setError(null);
    setRejectReason('');
    setPending(action);
  }

  async function confirmPending() {
    if (!pending) return;
    if (pending.kind === 'reject' && rejectReason.trim().length === 0) {
      setError('A rejection reason is required.');
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const { path, body } = actionRequest(pending, rejectReason.trim());
      const res = await fetch(`/api/backend${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
      });
      if (!res.ok) {
        const json = (await res.json().catch(() => null)) as { message?: string } | null;
        throw new Error(json?.message ?? 'Action failed.');
      }
      setPending(null);
      await loadPage(page, search, statusFilter);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Action failed.');
    } finally {
      setSubmitting(false);
    }
  }

  const totalPages = Math.max(1, Math.ceil(result.total / result.pageSize));

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <form onSubmit={handleSearchSubmit} className="flex gap-2">
          <Input
            placeholder="Search by name, email, or workspace…"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            className="max-w-sm"
          />
          <Button type="submit" variant="outline" disabled={loading}>
            Search
          </Button>
        </form>
        <select
          className="h-9 rounded-md border border-border bg-background px-2 text-sm"
          value={statusFilter}
          onChange={(event) => handleStatusFilterChange(event.target.value as StatusFilter)}
        >
          {STATUS_FILTERS.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      </div>

      {error && !pending ? <Alert>{error}</Alert> : null}

      <div className="overflow-x-auto rounded-xl border border-border bg-background">
        <table className="w-full min-w-[1100px] text-sm">
          <thead className="border-b border-border text-left text-xs uppercase tracking-wide text-muted-foreground">
            <tr>
              <th className="p-3">Owner</th>
              <th className="p-3">Workspace</th>
              <th className="p-3">Plan</th>
              <th className="p-3">Subscription</th>
              <th className="p-3">Onboarding</th>
              <th className="p-3">WhatsApp</th>
              <th className="p-3">Created</th>
              <th className="p-3">Last login</th>
              <th className="p-3">Actions</th>
            </tr>
          </thead>
          <tbody>
            {result.workspaces.map((row) => {
              const planValue = selectedPlan[row.companyId] ?? row.planCode ?? plans[0]?.code ?? '';
              return (
                <tr key={row.companyId} className="border-b border-border last:border-0 align-top">
                  <td className="p-3">
                    <div className="font-medium text-foreground">{row.ownerName ?? '—'}</div>
                    <div className="text-xs text-muted-foreground">{row.ownerEmail}</div>
                  </td>
                  <td className="p-3">{row.workspaceName}</td>
                  <td className="p-3">
                    <div className="flex flex-col gap-1.5">
                      <span>{row.planName ?? 'No plan'}</span>
                      {plans.length > 0 ? (
                        <select
                          className="h-8 rounded-md border border-border bg-background px-2 text-xs"
                          value={planValue}
                          onChange={(event) =>
                            setSelectedPlan((prev) => ({ ...prev, [row.companyId]: event.target.value }))
                          }
                        >
                          {plans.map((plan) => (
                            <option key={plan.code} value={plan.code}>
                              {plan.name}
                            </option>
                          ))}
                        </select>
                      ) : null}
                    </div>
                  </td>
                  <td className="p-3">
                    <Badge variant={subscriptionBadgeVariant(row.subscriptionStatus)}>
                      {row.subscriptionStatus ?? 'NONE'}
                    </Badge>
                    {row.subscriptionStatus === 'REJECTED' && row.rejectionReason ? (
                      <p className="mt-1 max-w-[220px] text-xs text-muted-foreground">{row.rejectionReason}</p>
                    ) : null}
                  </td>
                  <td className="p-3 text-xs">{row.onboardingStep ?? '—'}</td>
                  <td className="p-3 text-xs">{row.whatsappConnectionStatus ?? '—'}</td>
                  <td className="p-3 text-xs">{formatDate(row.createdAt)}</td>
                  <td className="p-3 text-xs">{formatDate(row.lastLoginAt)}</td>
                  <td className="p-3">
                    <div className="flex flex-col gap-1.5">
                      {row.onboardingStep === 'EMAIL_VERIFICATION' ? (
                        <Button type="button" size="sm" variant="outline" onClick={() => openAction({ kind: 'verify-email', row })}>
                          Verify email
                        </Button>
                      ) : null}

                      {row.subscriptionStatus === 'PENDING_APPROVAL' || row.subscriptionStatus === 'REJECTED' ? (
                        <>
                          <Button type="button" size="sm" onClick={() => openAction({ kind: 'approve', row })}>
                            Approve
                          </Button>
                          {row.subscriptionStatus === 'PENDING_APPROVAL' ? (
                            <Button
                              type="button"
                              size="sm"
                              variant="destructive"
                              onClick={() => openAction({ kind: 'reject', row })}
                            >
                              Reject
                            </Button>
                          ) : null}
                        </>
                      ) : null}

                      {row.subscriptionStatus === 'ACTIVE' && planValue ? (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          onClick={() => openAction({ kind: 'change-plan', row, planCode: planValue })}
                        >
                          Change plan
                        </Button>
                      ) : null}

                      {row.subscriptionStatus === 'SUSPENDED' ? (
                        <Button type="button" size="sm" variant="outline" onClick={() => openAction({ kind: 'reactivate', row })}>
                          Reactivate
                        </Button>
                      ) : row.subscriptionStatus === 'ACTIVE' ? (
                        <Button type="button" size="sm" variant="destructive" onClick={() => openAction({ kind: 'suspend', row })}>
                          Suspend
                        </Button>
                      ) : null}

                      {row.archivedAt ? (
                        <Button type="button" size="sm" variant="outline" onClick={() => openAction({ kind: 'restore', row })}>
                          Restore
                        </Button>
                      ) : row.subscriptionStatus !== 'ACTIVE' &&
                        row.subscriptionStatus !== 'TRIALING' &&
                        row.subscriptionStatus !== 'PAST_DUE' ? (
                        <Button type="button" size="sm" variant="outline" onClick={() => openAction({ kind: 'archive', row })}>
                          Archive
                        </Button>
                      ) : null}
                    </div>
                  </td>
                </tr>
              );
            })}
            {result.workspaces.length === 0 ? (
              <tr>
                <td colSpan={9} className="p-6 text-center text-muted-foreground">
                  No workspaces found.
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </div>

      <div className="flex items-center justify-between text-sm text-muted-foreground">
        <span>
          Page {page} of {totalPages} — {result.total} workspaces
        </span>
        <div className="flex gap-2">
          <Button type="button" size="sm" variant="outline" disabled={page <= 1 || loading} onClick={() => goToPage(page - 1)}>
            Previous
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={page >= totalPages || loading}
            onClick={() => goToPage(page + 1)}
          >
            Next
          </Button>
        </div>
      </div>

      {pending ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <Card className="w-full max-w-sm">
            <CardHeader>
              <CardTitle>{actionCopy(pending, plans).title}</CardTitle>
              <CardDescription>{actionCopy(pending, plans).description}</CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
              {error ? <Alert>{error}</Alert> : null}
              {pending.kind === 'reject' ? (
                <div className="space-y-1.5">
                  <Label htmlFor="reject-reason">Reason (shown to the customer)</Label>
                  <Textarea
                    id="reject-reason"
                    value={rejectReason}
                    onChange={(event) => setRejectReason(event.target.value)}
                    rows={3}
                  />
                </div>
              ) : null}
            </CardContent>
            <CardFooter className="flex justify-end gap-2">
              <Button type="button" variant="ghost" onClick={() => setPending(null)} disabled={submitting}>
                Cancel
              </Button>
              <Button type="button" onClick={confirmPending} disabled={submitting}>
                {submitting ? 'Working…' : 'Confirm'}
              </Button>
            </CardFooter>
          </Card>
        </div>
      ) : null}
    </div>
  );
}
