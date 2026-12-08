'use client';

import * as React from 'react';
import Link from 'next/link';
import { ArrowLeft } from 'lucide-react';
import { Alert, Badge, Button, Spinner } from '@cloudvision/ui';
import type { CampaignRecipientStatus, CampaignReport } from '@cloudvision/shared';

export interface CampaignReportClientProps {
  campaignId: string;
  initial: CampaignReport;
  canManage: boolean;
}

/**
 * WhatsApp-only statuses — Email campaigns were removed, so OPENED/CLICKED/
 * BOUNCED/UNSUBSCRIBED (Email-only) are no longer shown here, even though a
 * pre-existing Email campaign's raw counts may still include them.
 */
const RECIPIENT_STATUSES: CampaignRecipientStatus[] = ['QUEUED', 'SENT', 'DELIVERED', 'READ', 'FAILED'];

function formatDate(value: string | null): string {
  return value ? new Date(value).toLocaleString() : '—';
}

async function fetchReport(
  campaignId: string,
  status: CampaignRecipientStatus | '',
  page: number,
  pageSize: number,
): Promise<CampaignReport> {
  const params = new URLSearchParams({ page: String(page), pageSize: String(pageSize) });
  if (status) params.set('status', status);
  const res = await fetch(`/api/backend/campaigns/${campaignId}/report?${params.toString()}`);
  if (!res.ok) throw new Error('Failed to load report.');
  return (await res.json()) as CampaignReport;
}

export function CampaignReportClient({ campaignId, initial, canManage }: CampaignReportClientProps) {
  const [report, setReport] = React.useState(initial);
  const [status, setStatus] = React.useState<CampaignRecipientStatus | ''>('');
  const [page, setPage] = React.useState(1);
  const [loading, setLoading] = React.useState(false);
  const [retrying, setRetrying] = React.useState(false);
  const [retryError, setRetryError] = React.useState<string | null>(null);

  const totalPages = Math.max(1, Math.ceil(report.recipients.total / report.recipients.pageSize));

  async function reload(nextStatus: CampaignRecipientStatus | '', nextPage: number) {
    setLoading(true);
    try {
      const data = await fetchReport(campaignId, nextStatus, nextPage, report.recipients.pageSize);
      setReport(data);
    } catch {
      // Keep showing the last good page.
    } finally {
      setLoading(false);
    }
  }

  function handleStatusChange(next: CampaignRecipientStatus | '') {
    setStatus(next);
    setPage(1);
    void reload(next, 1);
  }

  function goToPage(next: number) {
    setPage(next);
    void reload(status, next);
  }

  async function handleRetryFailed() {
    setRetrying(true);
    setRetryError(null);
    try {
      const res = await fetch(`/api/backend/campaigns/${campaignId}/retry-failed`, { method: 'POST' });
      const json = (await res.json().catch(() => null)) as { message?: string } | null;
      if (!res.ok) throw new Error(json?.message ?? 'Failed to retry failed recipients.');
      await reload(status, page);
    } catch (error) {
      setRetryError(error instanceof Error ? error.message : 'Failed to retry failed recipients.');
    } finally {
      setRetrying(false);
    }
  }

  const failedCount = report.counts.FAILED ?? 0;

  return (
    <div className="space-y-6">
      <div>
        <Link href={`/campaigns/${campaignId}`} className="mb-1 inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
          <ArrowLeft className="h-3.5 w-3.5" />
          Back to campaign
        </Link>
        <h2 className="text-xl font-semibold text-foreground">{report.campaignName} — Report</h2>
      </div>

      {retryError ? <Alert>{retryError}</Alert> : null}

      <div className="flex flex-wrap gap-2">
        <Badge variant="neutral">Total: {report.totalRecipients}</Badge>
        <Badge variant="neutral">Eligible: {report.eligibleRecipients}</Badge>
        <Badge variant="neutral">Excluded: {report.excludedRecipients}</Badge>
        {RECIPIENT_STATUSES.filter((value) => (report.counts[value] ?? 0) > 0).map((value) => (
          <Badge key={value} variant="neutral">
            {value}: {report.counts[value]}
          </Badge>
        ))}
      </div>

      {canManage && failedCount > 0 ? (
        <Button type="button" variant="outline" onClick={() => void handleRetryFailed()} disabled={retrying}>
          {retrying ? 'Retrying…' : `Retry ${failedCount} failed`}
        </Button>
      ) : null}

      <select
        className="flex h-9 w-56 rounded-md border border-border bg-background px-3 text-sm shadow-sm"
        value={status}
        onChange={(event) => handleStatusChange(event.target.value as CampaignRecipientStatus | '')}
      >
        <option value="">All statuses</option>
        {RECIPIENT_STATUSES.map((value) => (
          <option key={value} value={value}>
            {value}
          </option>
        ))}
      </select>

      <div className="overflow-x-auto rounded-xl border border-border">
        <table className="w-full text-sm">
          <thead className="bg-muted/50 text-left text-xs uppercase text-muted-foreground">
            <tr>
              <th className="px-4 py-2 font-medium">Contact</th>
              <th className="px-4 py-2 font-medium">Destination</th>
              <th className="px-4 py-2 font-medium">Status</th>
              <th className="px-4 py-2 font-medium">Sent</th>
              <th className="px-4 py-2 font-medium">Failure reason</th>
            </tr>
          </thead>
          <tbody>
            {report.recipients.items.map((row) => (
              <tr key={row.id} className="border-t border-border">
                <td className="px-4 py-2 font-medium text-foreground">{row.contactName ?? '—'}</td>
                <td className="px-4 py-2 font-mono text-muted-foreground">{row.destination}</td>
                <td className="px-4 py-2">
                  <Badge variant="neutral">{row.status}</Badge>
                </td>
                <td className="px-4 py-2 text-muted-foreground">{formatDate(row.sentAt)}</td>
                <td className="px-4 py-2 text-muted-foreground">{row.failureReason ?? '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {loading ? (
        <div className="flex justify-center py-2">
          <Spinner />
        </div>
      ) : null}

      {report.recipients.total > report.recipients.pageSize ? (
        <div className="flex items-center justify-between text-sm text-muted-foreground">
          <span>
            Page {page} of {totalPages} — {report.recipients.total} recipient{report.recipients.total === 1 ? '' : 's'}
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
    </div>
  );
}
