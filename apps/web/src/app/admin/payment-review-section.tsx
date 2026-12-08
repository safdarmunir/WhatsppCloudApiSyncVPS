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
  Label,
  Textarea,
} from '@cloudvision/ui';
import type { AdminPaymentSubmissionRow, PaymentSubmissionStatus } from '@cloudvision/shared';

/**
 * The SUPER_ADMIN payment verification queue.
 *
 * Nothing here decides anything on its own: every approve/reject is an
 * explicit click that calls the admin API, which is the only place a
 * subscription is activated. A screenshot being present never approves
 * anything by itself.
 */
export function PaymentReviewSection({
  initialSubmissions,
}: {
  initialSubmissions: AdminPaymentSubmissionRow[];
}) {
  const router = useRouter();
  const [submissions, setSubmissions] = React.useState(initialSubmissions);
  const [filter, setFilter] = React.useState<PaymentSubmissionStatus | 'ALL'>('PENDING');
  const [busyId, setBusyId] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [rejectingId, setRejectingId] = React.useState<string | null>(null);
  const [reason, setReason] = React.useState('');

  const visible = submissions.filter((row) => filter === 'ALL' || row.status === filter);

  async function act(id: string, action: 'approve' | 'reject', body?: unknown) {
    setBusyId(id);
    setError(null);
    try {
      const res = await fetch(`/api/backend/admin/payments/${id}/${action}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body ?? {}),
      });
      const json = (await res.json().catch(() => null)) as {
        submission?: AdminPaymentSubmissionRow;
        message?: string;
      } | null;
      if (!res.ok) throw new Error(json?.message ?? `Could not ${action} this payment.`);

      setSubmissions((prev) =>
        prev.map((row) =>
          row.id === id
            ? { ...row, ...(json?.submission ?? {}), id: row.id, companyName: row.companyName }
            : row,
        ),
      );
      setRejectingId(null);
      setReason('');
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : `Could not ${action} this payment.`);
    } finally {
      setBusyId(null);
    }
  }

  return (
    <section className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold">Payment verification</h2>
          <p className="text-sm text-muted-foreground">
            Manual payments awaiting review. Approving activates the workspace on the plan it paid
            for.
          </p>
        </div>
        <div className="inline-flex rounded-lg border border-border bg-muted/40 p-1">
          {(['PENDING', 'APPROVED', 'REJECTED', 'ALL'] as const).map((value) => (
            <button
              key={value}
              type="button"
              onClick={() => setFilter(value)}
              className={`rounded-md px-3 py-1.5 text-xs font-medium uppercase tracking-wide transition-colors ${
                filter === value
                  ? 'bg-background text-foreground shadow-sm'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              {value}
            </button>
          ))}
        </div>
      </div>

      {error ? <Alert>{error}</Alert> : null}

      {visible.length === 0 ? (
        <Card>
          <CardContent className="p-6 text-sm text-muted-foreground">
            No {filter === 'ALL' ? '' : filter.toLowerCase()} payment submissions.
          </CardContent>
        </Card>
      ) : (
        <div className="space-y-3">
          {visible.map((row) => (
            <Card key={row.id}>
              <CardHeader className="gap-1 pb-3">
                <div className="flex flex-wrap items-center gap-2">
                  <CardTitle className="text-base">{row.companyName}</CardTitle>
                  <StatusBadge status={row.status} />
                  <span className="text-xs text-muted-foreground">{row.organizationName}</span>
                </div>
                <CardDescription>
                  {row.submittedByName ?? 'Unknown'} · {row.submittedByEmail ?? '—'} ·{' '}
                  {new Date(row.submittedAt).toLocaleString()}
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-4">
                <dl className="grid gap-3 sm:grid-cols-4">
                  <Detail label="Plan" value={row.planName} />
                  <Detail
                    label="Amount"
                    value={`${row.currency === 'PKR' ? 'Rs. ' : '$'}${Number(
                      row.amount,
                    ).toLocaleString(
                      'en-US',
                    )} / ${row.billingCycle === 'YEARLY' ? 'year' : 'month'}`}
                  />
                  <Detail
                    label="Method"
                    value={
                      row.method === 'MOBILE_WALLET' ? 'Mobile Wallet' : 'Bank / Raast Transfer'
                    }
                  />
                  <Detail label="Reference" value={row.referenceId} />
                </dl>

                {row.note ? (
                  <p className="rounded-md bg-muted/50 p-3 text-sm text-muted-foreground">
                    Note: {row.note}
                  </p>
                ) : null}

                {row.rejectionReason ? (
                  <p className="text-sm text-destructive">Rejected: {row.rejectionReason}</p>
                ) : null}

                <div className="flex flex-wrap items-center gap-2">
                  <a
                    href={`/api/backend/admin/payments/${row.id}/receipt`}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex h-9 items-center justify-center rounded-md border border-border px-4 text-sm font-medium transition-colors hover:bg-muted"
                  >
                    View receipt ({row.receiptFilename})
                  </a>

                  {row.status === 'PENDING' ? (
                    <>
                      <Button
                        type="button"
                        disabled={busyId === row.id}
                        onClick={() => act(row.id, 'approve')}
                      >
                        {busyId === row.id ? 'Working…' : 'Approve'}
                      </Button>
                      <Button
                        type="button"
                        variant="outline"
                        disabled={busyId === row.id}
                        onClick={() => {
                          setRejectingId(rejectingId === row.id ? null : row.id);
                          setReason('');
                        }}
                      >
                        Reject
                      </Button>
                    </>
                  ) : (
                    <span className="text-xs text-muted-foreground">
                      Reviewed
                      {row.reviewedByName ? ` by ${row.reviewedByName}` : ''}
                      {row.reviewedAt ? ` · ${new Date(row.reviewedAt).toLocaleString()}` : ''}
                    </span>
                  )}
                </div>

                {rejectingId === row.id ? (
                  <div className="space-y-2 rounded-lg border border-destructive/40 bg-destructive/5 p-4">
                    <Label htmlFor={`reason-${row.id}`}>
                      Rejection reason (shown to the customer)
                    </Label>
                    <Textarea
                      id={`reason-${row.id}`}
                      rows={2}
                      value={reason}
                      onChange={(event) => setReason(event.target.value)}
                      placeholder="e.g. The transaction ID does not match any payment we received."
                    />
                    <div className="flex gap-2">
                      <Button
                        type="button"
                        disabled={reason.trim().length < 5 || busyId === row.id}
                        onClick={() => act(row.id, 'reject', { reason: reason.trim() })}
                      >
                        Confirm rejection
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        onClick={() => setRejectingId(null)}
                        disabled={busyId === row.id}
                      >
                        Cancel
                      </Button>
                    </div>
                  </div>
                ) : null}
              </CardContent>
            </Card>
          ))}
        </div>
      )}
    </section>
  );
}

function StatusBadge({ status }: { status: PaymentSubmissionStatus }) {
  if (status === 'APPROVED') return <Badge variant="success">Approved</Badge>;
  if (status === 'REJECTED') return <Badge variant="danger">Rejected</Badge>;
  return <Badge variant="warning">Pending</Badge>;
}

function Detail({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <dt className="text-xs uppercase tracking-wide text-muted-foreground">{label}</dt>
      <dd className="mt-0.5 break-words text-sm font-medium text-foreground">{value}</dd>
    </div>
  );
}
