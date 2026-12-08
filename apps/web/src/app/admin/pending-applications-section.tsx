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
  Label,
  Textarea,
} from '@cloudvision/ui';
import type { AdminWorkspaceRow, PlanSummary } from '@cloudvision/shared';

type PendingAction =
  | { kind: 'approve'; row: AdminWorkspaceRow }
  | { kind: 'reject'; row: AdminWorkspaceRow }
  | { kind: 'change-plan'; row: AdminWorkspaceRow; planCode: string };

function formatDate(value: string | null): string {
  if (!value) return '—';
  return new Date(value).toLocaleString();
}

/**
 * Always-visible "Pending Applications" section — fetched from the
 * dedicated GET /admin/applications endpoint independently of the general
 * workspaces table's search/filter/pagination state below, so a Super
 * Admin can never miss a new application just because the table is
 * filtered or scrolled elsewhere.
 */
export function PendingApplicationsSection({
  initialApplications,
  plans,
}: {
  initialApplications: AdminWorkspaceRow[];
  plans: PlanSummary[];
}) {
  const [applications, setApplications] = React.useState(initialApplications);
  const [selectedPlan, setSelectedPlan] = React.useState<Record<string, string>>({});
  const [pending, setPending] = React.useState<PendingAction | null>(null);
  const [rejectReason, setRejectReason] = React.useState('');
  const [submitting, setSubmitting] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  async function refresh() {
    const res = await fetch('/api/backend/admin/applications');
    if (res.ok) {
      const body = (await res.json()) as { applications: AdminWorkspaceRow[] };
      setApplications(body.applications);
    }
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
      const path =
        pending.kind === 'approve'
          ? `/admin/workspaces/${pending.row.companyId}/approve`
          : pending.kind === 'reject'
            ? `/admin/workspaces/${pending.row.companyId}/reject`
            : `/admin/workspaces/${pending.row.companyId}/change-plan`;
      const body =
        pending.kind === 'reject'
          ? { reason: rejectReason.trim() }
          : pending.kind === 'change-plan'
            ? { planCode: pending.planCode }
            : undefined;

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
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Action failed.');
    } finally {
      setSubmitting(false);
    }
  }

  function actionCopy(action: PendingAction): { title: string; description: string } {
    if (action.kind === 'approve') {
      return {
        title: 'Approve this application?',
        description: `${action.row.workspaceName} will gain dashboard access on the ${action.row.planName ?? 'selected'} plan.`,
      };
    }
    if (action.kind === 'reject') {
      return {
        title: 'Reject this application?',
        description: `${action.row.workspaceName} will be told their application was not approved, with the reason below.`,
      };
    }
    const plan = plans.find((p) => p.code === action.planCode);
    return {
      title: 'Change plan before approval?',
      description: `Move ${action.row.workspaceName} to the ${plan?.name ?? action.planCode} plan.`,
    };
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Pending Applications</CardTitle>
        <CardDescription>New signups awaiting review — approve, reject, or change their plan.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {error && !pending ? <Alert>{error}</Alert> : null}

        {applications.length === 0 ? (
          <p className="text-sm text-muted-foreground">No pending applications right now.</p>
        ) : (
          <div className="overflow-x-auto rounded-xl border border-border">
            <table className="w-full min-w-[900px] text-sm">
              <thead className="border-b border-border text-left text-xs uppercase tracking-wide text-muted-foreground">
                <tr>
                  <th className="p-3">Customer</th>
                  <th className="p-3">Business / workspace</th>
                  <th className="p-3">Selected plan</th>
                  <th className="p-3">Status</th>
                  <th className="p-3">Email verified</th>
                  <th className="p-3">Signed up</th>
                  <th className="p-3">Actions</th>
                </tr>
              </thead>
              <tbody>
                {applications.map((row) => {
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
                        <Badge variant="warning">{row.subscriptionStatus === 'REJECTED' ? 'REJECTED' : 'PENDING'}</Badge>
                        {row.subscriptionStatus === 'REJECTED' && row.rejectionReason ? (
                          <p className="mt-1 max-w-[200px] text-xs text-muted-foreground">{row.rejectionReason}</p>
                        ) : null}
                      </td>
                      <td className="p-3">
                        <Badge variant={row.emailVerified ? 'success' : 'neutral'}>
                          {row.emailVerified ? 'Verified' : 'Unverified'}
                        </Badge>
                      </td>
                      <td className="p-3 text-xs">{formatDate(row.createdAt)}</td>
                      <td className="p-3">
                        <div className="flex flex-col gap-1.5">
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
                          {planValue ? (
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              onClick={() => openAction({ kind: 'change-plan', row, planCode: planValue })}
                            >
                              Change plan
                            </Button>
                          ) : null}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </CardContent>

      {pending ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <Card className="w-full max-w-sm">
            <CardHeader>
              <CardTitle>{actionCopy(pending).title}</CardTitle>
              <CardDescription>{actionCopy(pending).description}</CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
              {error ? <Alert>{error}</Alert> : null}
              {pending.kind === 'reject' ? (
                <div className="space-y-1.5">
                  <Label htmlFor="pending-reject-reason">Reason (shown to the customer)</Label>
                  <Textarea
                    id="pending-reject-reason"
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
    </Card>
  );
}
