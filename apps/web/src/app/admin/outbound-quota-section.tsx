'use client';

import * as React from 'react';
import { useRouter } from 'next/navigation';
import {
  Alert,
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Input,
  Label,
  Textarea,
} from '@cloudvision/ui';
import type { AdminOutboundQuotaView, QuotaAllowanceScope } from '@cloudvision/shared';

const count = (value: number) => value.toLocaleString('en-US');

function formatDate(iso: string | null): string {
  if (!iso) return '—';
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleDateString('en-US', { timeZone: 'UTC' });
}

/**
 * SUPER_ADMIN outbound-quota panel for one workspace.
 *
 * Grants extra capacity *on top of* the plan — the shared Plan row is never
 * edited here, and usage is never reset. The buttons below are convenience
 * only: the API enforces SUPER_ADMIN server-side, so hiding them is not what
 * protects this.
 */
export function OutboundQuotaSection({
  workspaces,
}: {
  workspaces: Array<{ companyId: string; companyName: string }>;
}) {
  const router = useRouter();
  const [companyId, setCompanyId] = React.useState('');
  const [view, setView] = React.useState<AdminOutboundQuotaView | null>(null);
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);

  const [additionalMessages, setAdditionalMessages] = React.useState('');
  const [reason, setReason] = React.useState('');
  const [scope, setScope] = React.useState<QuotaAllowanceScope>('CURRENT_MONTH');

  const load = React.useCallback(async (id: string) => {
    if (!id) {
      setView(null);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(`/api/backend/admin/workspaces/${id}/outbound-quota`);
      const json = (await res.json().catch(() => null)) as {
        quota?: AdminOutboundQuotaView;
        message?: string;
      } | null;
      if (!res.ok || !json?.quota) throw new Error(json?.message ?? 'Could not load quota.');
      setView(json.quota);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load quota.');
      setView(null);
    } finally {
      setLoading(false);
    }
  }, []);

  async function submitGrant() {
    if (!view) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(
        `/api/backend/admin/workspaces/${view.companyId}/outbound-quota/allowance`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            additionalMessages: Number(additionalMessages),
            reason: reason.trim(),
            scope,
          }),
        },
      );
      const json = (await res.json().catch(() => null)) as {
        quota?: AdminOutboundQuotaView;
        message?: string;
      } | null;
      if (!res.ok) throw new Error(json?.message ?? 'Could not grant the allowance.');
      if (json?.quota) setView(json.quota);
      setAdditionalMessages('');
      setReason('');
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not grant the allowance.');
    } finally {
      setBusy(false);
    }
  }

  async function revoke(allowanceId: string) {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/backend/admin/outbound-quota/allowance/${allowanceId}/revoke`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      if (!res.ok) {
        const json = (await res.json().catch(() => null)) as { message?: string } | null;
        throw new Error(json?.message ?? 'Could not revoke the allowance.');
      }
      await load(view!.companyId);
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not revoke the allowance.');
    } finally {
      setBusy(false);
    }
  }

  const usage = view?.usage;
  const canSubmit = Number(additionalMessages) > 0 && reason.trim().length >= 5 && !busy;

  return (
    <section className="space-y-4">
      <div>
        <h2 className="text-lg font-semibold">Outbound message quota</h2>
        <p className="text-sm text-muted-foreground">
          Grant a workspace extra monthly capacity without changing its plan. Usage is never reset —
          only the ceiling moves.
        </p>
      </div>

      {error ? <Alert>{error}</Alert> : null}

      <div className="flex flex-wrap items-end gap-3">
        <div className="space-y-1.5">
          <Label htmlFor="quota-workspace">Workspace</Label>
          <select
            id="quota-workspace"
            className="flex h-9 w-80 rounded-md border border-border bg-background px-3 text-sm shadow-sm"
            value={companyId}
            onChange={(event) => {
              setCompanyId(event.target.value);
              void load(event.target.value);
            }}
          >
            <option value="">Select a workspace…</option>
            {workspaces.map((w) => (
              <option key={w.companyId} value={w.companyId}>
                {w.companyName}
              </option>
            ))}
          </select>
        </div>
        {loading ? <span className="pb-2 text-sm text-muted-foreground">Loading…</span> : null}
      </div>

      {view && usage ? (
        <>
          <Card>
            <CardHeader className="pb-3">
              <CardTitle className="text-base">
                {view.companyName}
                {view.planName ? ` · ${view.planName}` : ''}
              </CardTitle>
              <CardDescription>
                This month&rsquo;s outbound allowance and how it is made up.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <dl className="grid gap-4 sm:grid-cols-3 lg:grid-cols-6">
                <Figure
                  label="Base plan limit"
                  value={usage.planLimit === null ? 'Unlimited' : count(usage.planLimit)}
                />
                <Figure
                  label="Additional allowance"
                  value={`+${count(usage.additionalAllowance)}`}
                />
                <Figure
                  label="Effective limit"
                  value={usage.limit === null ? 'Unlimited' : count(usage.limit)}
                  emphasis
                />
                <Figure label="Used this month" value={count(usage.used)} />
                <Figure
                  label="Remaining"
                  value={usage.remaining === null ? '—' : count(usage.remaining)}
                  tone={usage.remaining === 0 ? 'danger' : undefined}
                />
                <Figure label="Resets" value={formatDate(usage.resetAt)} />
              </dl>
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="pb-3">
              <CardTitle className="text-base">Increase quota</CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="grid gap-4 sm:grid-cols-3">
                <div className="space-y-1.5">
                  <Label htmlFor="quota-amount">Additional messages</Label>
                  <Input
                    id="quota-amount"
                    inputMode="numeric"
                    placeholder="500"
                    value={additionalMessages}
                    onChange={(event) =>
                      setAdditionalMessages(event.target.value.replace(/[^\d]/g, ''))
                    }
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="quota-scope">Applies to</Label>
                  <select
                    id="quota-scope"
                    className="flex h-9 w-full rounded-md border border-border bg-background px-3 text-sm shadow-sm"
                    value={scope}
                    onChange={(event) => setScope(event.target.value as QuotaAllowanceScope)}
                  >
                    <option value="CURRENT_MONTH">This month only</option>
                    <option value="PERSISTENT">Every month (until revoked)</option>
                  </select>
                </div>
                <div className="space-y-1.5 sm:col-span-3">
                  <Label htmlFor="quota-reason">Reason (recorded in the audit trail)</Label>
                  <Textarea
                    id="quota-reason"
                    rows={2}
                    placeholder="e.g. Goodwill credit after the March outage — ticket CV-4821."
                    value={reason}
                    onChange={(event) => setReason(event.target.value)}
                  />
                </div>
              </div>
              <Button type="button" onClick={submitGrant} disabled={!canSubmit}>
                {busy ? 'Working…' : 'Increase quota'}
              </Button>
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="pb-3">
              <CardTitle className="text-base">Adjustment history</CardTitle>
            </CardHeader>
            <CardContent>
              {view.grants.length === 0 ? (
                <p className="text-sm text-muted-foreground">
                  No quota adjustments for this workspace.
                </p>
              ) : (
                <div className="overflow-hidden rounded-lg border border-border">
                  <table className="w-full text-sm">
                    <thead className="bg-muted/50 text-left text-xs uppercase text-muted-foreground">
                      <tr>
                        <th className="px-3 py-2 font-medium">Amount</th>
                        <th className="px-3 py-2 font-medium">Scope</th>
                        <th className="px-3 py-2 font-medium">Reason</th>
                        <th className="px-3 py-2 font-medium">Granted by</th>
                        <th className="px-3 py-2 font-medium">Granted</th>
                        <th className="px-3 py-2 font-medium">Status</th>
                        <th className="px-3 py-2 font-medium" />
                      </tr>
                    </thead>
                    <tbody>
                      {view.grants.map((g) => (
                        <tr key={g.id} className="border-t border-border">
                          <td className="px-3 py-2 font-medium tabular-nums">
                            +{count(g.additionalMessages)}
                          </td>
                          <td className="px-3 py-2 text-muted-foreground">
                            {g.scope === 'PERSISTENT'
                              ? 'Every month'
                              : `Month ${g.periodStart ?? ''}`}
                          </td>
                          <td className="max-w-xs px-3 py-2 text-muted-foreground">{g.reason}</td>
                          <td className="px-3 py-2 text-muted-foreground">
                            {g.grantedByName ?? '—'}
                          </td>
                          <td className="px-3 py-2 text-muted-foreground" suppressHydrationWarning>
                            {formatDate(g.grantedAt)}
                          </td>
                          <td className="px-3 py-2">
                            {g.active ? (
                              <Badge variant="success">Active</Badge>
                            ) : (
                              <Badge variant="neutral">Revoked</Badge>
                            )}
                          </td>
                          <td className="px-3 py-2 text-right">
                            {g.active ? (
                              <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                disabled={busy}
                                onClick={() => revoke(g.id)}
                              >
                                Revoke
                              </Button>
                            ) : null}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </CardContent>
          </Card>
        </>
      ) : null}
    </section>
  );
}

function Figure({
  label,
  value,
  emphasis,
  tone,
}: {
  label: string;
  value: string;
  emphasis?: boolean;
  tone?: 'danger';
}) {
  const color =
    tone === 'danger' ? 'text-destructive' : emphasis ? 'text-primary' : 'text-foreground';
  return (
    <div>
      <dt className="text-xs uppercase tracking-wide text-muted-foreground">{label}</dt>
      <dd className={`mt-0.5 text-lg font-semibold tabular-nums ${color}`}>{value}</dd>
    </div>
  );
}
