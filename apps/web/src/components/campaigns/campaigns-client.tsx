'use client';

import * as React from 'react';
import Link from 'next/link';
import { MessageSquare, Megaphone } from 'lucide-react';
import { Alert, Badge, Button, EmptyState, Spinner } from '@cloudvision/ui';
import type { CampaignChannel, CampaignListResult, CampaignStatus, CampaignSummary } from '@cloudvision/shared';

type RowAction = 'delete' | 'duplicate';

async function callApiAction<T>(path: string, method: 'POST' | 'DELETE' = 'POST'): Promise<T> {
  const res = await fetch(`/api/backend${path}`, { method });
  const json = (await res.json().catch(() => null)) as (T & { message?: string }) | null;
  if (!res.ok) throw new Error(json?.message ?? 'Request failed.');
  return json as T;
}

export interface CampaignsClientProps {
  initial: CampaignListResult;
  canManage: boolean;
  initialChannel?: CampaignChannel;
}

const STATUS_BADGE: Record<CampaignStatus, 'neutral' | 'success' | 'warning' | 'danger' | 'primary'> = {
  DRAFT: 'neutral',
  SCHEDULED: 'primary',
  QUEUED: 'primary',
  RUNNING: 'success',
  PAUSED: 'warning',
  COMPLETED: 'success',
  FAILED: 'danger',
  CANCELLED: 'neutral',
};

async function fetchCampaigns(
  channel: CampaignChannel | '',
  status: CampaignStatus | '',
  page: number,
  pageSize: number,
): Promise<CampaignListResult> {
  const params = new URLSearchParams({ page: String(page), pageSize: String(pageSize) });
  if (channel) params.set('channel', channel);
  if (status) params.set('status', status);
  const res = await fetch(`/api/backend/campaigns?${params.toString()}`);
  if (!res.ok) throw new Error('Failed to load campaigns.');
  return (await res.json()) as CampaignListResult;
}

function formatDate(value: string | null): string {
  return value ? new Date(value).toLocaleString() : '—';
}

export function CampaignsClient({ initial, canManage, initialChannel }: CampaignsClientProps) {
  const [result, setResult] = React.useState(initial);
  const [channel, setChannel] = React.useState<CampaignChannel | ''>(initialChannel ?? '');
  const [status, setStatus] = React.useState<CampaignStatus | ''>('');
  const [page, setPage] = React.useState(1);
  const [loading, setLoading] = React.useState(false);
  const [rowBusy, setRowBusy] = React.useState<{ id: string; action: RowAction } | null>(null);
  const [rowError, setRowError] = React.useState<string | null>(null);

  const totalPages = Math.max(1, Math.ceil(result.total / result.pageSize));

  const reload = React.useCallback(
    async (nextChannel: CampaignChannel | '', nextStatus: CampaignStatus | '', nextPage: number) => {
      setLoading(true);
      try {
        const data = await fetchCampaigns(nextChannel, nextStatus, nextPage, 20);
        setResult(data);
      } catch {
        // Keep showing the last good page.
      } finally {
        setLoading(false);
      }
    },
    [],
  );

  React.useEffect(() => {
    setPage(1);
    void reload(channel, status, 1);
  }, [channel, status, reload]);

  function goToPage(next: number) {
    setPage(next);
    void reload(channel, status, next);
  }

  async function handleDuplicate(campaign: CampaignSummary) {
    setRowError(null);
    setRowBusy({ id: campaign.id, action: 'duplicate' });
    try {
      const created = await callApiAction<{ campaign: CampaignSummary }>(`/campaigns/${campaign.id}/duplicate`);
      setResult((prev) => ({ ...prev, campaigns: [created.campaign, ...prev.campaigns], total: prev.total + 1 }));
    } catch (error) {
      setRowError(error instanceof Error ? error.message : 'Failed to duplicate this campaign.');
    } finally {
      setRowBusy(null);
    }
  }

  async function handleDelete(campaign: CampaignSummary) {
    if (!window.confirm(`Delete draft "${campaign.name}"? This cannot be undone.`)) return;
    setRowError(null);
    setRowBusy({ id: campaign.id, action: 'delete' });
    try {
      await callApiAction(`/campaigns/${campaign.id}`, 'DELETE');
      setResult((prev) => ({ ...prev, campaigns: prev.campaigns.filter((c) => c.id !== campaign.id), total: Math.max(0, prev.total - 1) }));
    } catch (error) {
      setRowError(error instanceof Error ? error.message : 'Failed to delete this draft.');
    } finally {
      setRowBusy(null);
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-xl font-semibold text-foreground">Campaigns</h2>
          <p className="text-sm text-muted-foreground">Bulk WhatsApp sends to your contact groups.</p>
        </div>
        {canManage ? (
          <div className="flex gap-2">
            <Link href="/campaigns/whatsapp/new">
              <Button type="button">
                <MessageSquare className="h-4 w-4" />
                Create WhatsApp Campaign
              </Button>
            </Link>
          </div>
        ) : null}
      </div>

      <div className="flex flex-wrap gap-3">
        <select
          className="flex h-9 w-48 rounded-md border border-border bg-background px-3 text-sm shadow-sm"
          value={channel}
          onChange={(event) => setChannel(event.target.value as CampaignChannel | '')}
        >
          <option value="">All channels</option>
          <option value="WHATSAPP">WhatsApp</option>
        </select>
        <select
          className="flex h-9 w-48 rounded-md border border-border bg-background px-3 text-sm shadow-sm"
          value={status}
          onChange={(event) => setStatus(event.target.value as CampaignStatus | '')}
        >
          <option value="">All statuses</option>
          {(['DRAFT', 'SCHEDULED', 'QUEUED', 'RUNNING', 'PAUSED', 'COMPLETED', 'FAILED', 'CANCELLED'] as CampaignStatus[]).map(
            (value) => (
              <option key={value} value={value}>
                {value}
              </option>
            ),
          )}
        </select>
      </div>

      {rowError ? <Alert>{rowError}</Alert> : null}

      {result.campaigns.length === 0 && !loading ? (
        <EmptyState
          icon={<Megaphone className="h-8 w-8" />}
          title={channel || status ? 'No campaigns match your filters' : 'No campaigns yet'}
          description={
            channel || status
              ? 'Try a different channel or status.'
              : 'Create a WhatsApp campaign to message a contact group in bulk.'
          }
        />
      ) : (
        <div className="overflow-hidden rounded-xl border border-border">
          <table className="w-full text-sm">
            <thead className="bg-muted/50 text-left text-xs uppercase text-muted-foreground">
              <tr>
                <th className="px-4 py-2 font-medium">Name</th>
                <th className="px-4 py-2 font-medium">Channel</th>
                <th className="px-4 py-2 font-medium">Group</th>
                <th className="px-4 py-2 font-medium">Total</th>
                <th className="px-4 py-2 font-medium">Eligible</th>
                <th className="px-4 py-2 font-medium">Status</th>
                <th className="px-4 py-2 font-medium">Created</th>
                <th className="px-4 py-2 font-medium">Scheduled</th>
                <th className="px-4 py-2 font-medium">Actions</th>
              </tr>
            </thead>
            <tbody>
              {result.campaigns.map((campaign) => (
                <CampaignRow
                  key={campaign.id}
                  campaign={campaign}
                  canManage={canManage}
                  busy={rowBusy?.id === campaign.id ? rowBusy.action : null}
                  anyRowBusy={rowBusy !== null}
                  onDuplicate={() => void handleDuplicate(campaign)}
                  onDelete={() => void handleDelete(campaign)}
                />
              ))}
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
            Page {page} of {totalPages} — {result.total} campaign{result.total === 1 ? '' : 's'}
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

function CampaignRow({
  campaign,
  canManage,
  busy,
  anyRowBusy,
  onDuplicate,
  onDelete,
}: {
  campaign: CampaignSummary;
  canManage: boolean;
  busy: RowAction | null;
  anyRowBusy: boolean;
  onDuplicate: () => void;
  onDelete: () => void;
}) {
  return (
    <tr className="border-t border-border">
      <td className="px-4 py-2 font-medium text-foreground">
        <Link href={`/campaigns/${campaign.id}`} className="hover:underline">
          {campaign.name}
        </Link>
      </td>
      <td className="px-4 py-2">
        <Badge variant="neutral">{campaign.channel === 'WHATSAPP' ? 'WhatsApp' : 'Email'}</Badge>
      </td>
      <td className="px-4 py-2 text-muted-foreground">{campaign.groupName}</td>
      <td className="px-4 py-2 text-muted-foreground">{campaign.totalRecipients}</td>
      <td className="px-4 py-2 text-muted-foreground">{campaign.eligibleRecipients}</td>
      <td className="px-4 py-2">
        <Badge variant={STATUS_BADGE[campaign.status]}>{campaign.status}</Badge>
      </td>
      <td className="px-4 py-2 text-muted-foreground">{formatDate(campaign.createdAt)}</td>
      <td className="px-4 py-2 text-muted-foreground">{formatDate(campaign.scheduledAt)}</td>
      <td className="px-4 py-2">
        <div className="flex flex-wrap gap-3">
          <Link href={`/campaigns/${campaign.id}`} className="text-sm font-medium text-primary hover:underline">
            View
          </Link>
          {canManage && campaign.status === 'DRAFT' && campaign.channel === 'WHATSAPP' ? (
            <Link href={`/campaigns/${campaign.id}/edit`} className="text-sm font-medium text-primary hover:underline">
              Edit
            </Link>
          ) : null}
          <Link href={`/campaigns/${campaign.id}/report`} className="text-sm font-medium text-primary hover:underline">
            Report
          </Link>
          {canManage && campaign.channel === 'WHATSAPP' ? (
            <button
              type="button"
              onClick={onDuplicate}
              disabled={anyRowBusy}
              className="text-sm font-medium text-primary hover:underline disabled:opacity-50"
            >
              {busy === 'duplicate' ? 'Duplicating…' : 'Duplicate'}
            </button>
          ) : null}
          {canManage && campaign.status === 'DRAFT' ? (
            <button
              type="button"
              onClick={onDelete}
              disabled={anyRowBusy}
              className="text-sm font-medium text-destructive hover:underline disabled:opacity-50"
            >
              {busy === 'delete' ? 'Deleting…' : 'Delete'}
            </button>
          ) : null}
        </div>
      </td>
    </tr>
  );
}
