'use client';

import * as React from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { ArrowLeft } from 'lucide-react';
import { Alert, Badge, Button, Card, CardContent, CardHeader, CardTitle } from '@cloudvision/ui';
import type { CampaignDetail, CampaignStatus } from '@cloudvision/shared';

export interface CampaignDetailClientProps {
  initial: CampaignDetail;
  canManage: boolean;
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

async function callApi<T>(path: string, method: 'POST' | 'DELETE' = 'POST'): Promise<T> {
  const res = await fetch(`/api/backend${path}`, { method });
  const json = (await res.json().catch(() => null)) as (T & { message?: string }) | null;
  if (!res.ok) throw new Error(json?.message ?? 'Request failed.');
  return json as T;
}

function formatDate(value: string | null): string {
  return value ? new Date(value).toLocaleString() : '—';
}

export function CampaignDetailClient({ initial, canManage }: CampaignDetailClientProps) {
  const router = useRouter();
  const [campaign, setCampaign] = React.useState(initial);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  async function runAction(action: 'pause' | 'resume' | 'cancel' | 'unschedule' | 'retry-failed') {
    setBusy(true);
    setError(null);
    try {
      const result = await callApi<{ campaign: CampaignDetail }>(`/campaigns/${campaign.id}/${action}`);
      setCampaign(result.campaign);
    } catch (err) {
      setError(err instanceof Error ? err.message : `Failed to ${action} this campaign.`);
    } finally {
      setBusy(false);
    }
  }

  async function handleDelete() {
    if (!window.confirm(`Delete draft "${campaign.name}"? This cannot be undone.`)) return;
    setBusy(true);
    setError(null);
    try {
      await callApi<{ success: true }>(`/campaigns/${campaign.id}`, 'DELETE');
      router.push('/campaigns');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete this draft.');
      setBusy(false);
    }
  }

  async function handleDuplicate() {
    setBusy(true);
    setError(null);
    try {
      const result = await callApi<{ campaign: CampaignDetail }>(`/campaigns/${campaign.id}/duplicate`);
      router.push(`/campaigns/${result.campaign.id}/edit`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to duplicate this campaign.');
      setBusy(false);
    }
  }

  return (
    <div className="max-w-2xl space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <Link href="/campaigns" className="mb-1 inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
            <ArrowLeft className="h-3.5 w-3.5" />
            Back to campaigns
          </Link>
          <h2 className="text-xl font-semibold text-foreground">{campaign.name}</h2>
        </div>
        <Badge variant={STATUS_BADGE[campaign.status]}>{campaign.status}</Badge>
      </div>

      {error ? <Alert>{error}</Alert> : null}

      <Card>
        <CardHeader>
          <CardTitle>Overview</CardTitle>
        </CardHeader>
        <CardContent className="space-y-1.5 text-sm">
          <p>
            <span className="text-muted-foreground">Channel: </span>
            {campaign.channel === 'WHATSAPP' ? 'WhatsApp' : 'Email'}
          </p>
          <p>
            <span className="text-muted-foreground">Group: </span>
            {campaign.groupName}
          </p>
          {campaign.channel === 'WHATSAPP' ? (
            <p>
              <span className="text-muted-foreground">Template: </span>
              {campaign.templateName ? `${campaign.templateName} (${campaign.templateLanguage})` : '—'}
            </p>
          ) : (
            <>
              <p>
                <span className="text-muted-foreground">Subject: </span>
                {campaign.subject ?? '—'}
              </p>
              <p>
                <span className="text-muted-foreground">From: </span>
                {campaign.fromName ? `${campaign.fromName} <${campaign.fromEmail}>` : '—'}
              </p>
            </>
          )}
          <p>
            <span className="text-muted-foreground">Total recipients: </span>
            {campaign.totalRecipients}
          </p>
          <p>
            <span className="text-muted-foreground">Eligible recipients: </span>
            {campaign.eligibleRecipients}
          </p>
          <p>
            <span className="text-muted-foreground">Created: </span>
            {formatDate(campaign.createdAt)}
          </p>
          <p>
            <span className="text-muted-foreground">Scheduled for: </span>
            {formatDate(campaign.scheduledAt)}
          </p>
          <p>
            <span className="text-muted-foreground">Started: </span>
            {formatDate(campaign.startedAt)}
          </p>
          <p>
            <span className="text-muted-foreground">Completed: </span>
            {formatDate(campaign.completedAt)}
          </p>
        </CardContent>
      </Card>

      {campaign.status === 'DRAFT' ? (
        <Alert>
          {canManage
            ? 'This draft is not visible to recipients yet. Edit it to pick up where you left off, or cancel it if you no longer need it.'
            : 'This draft can only be completed from within the campaign builder. Ask a workspace admin or owner to edit or cancel it.'}
        </Alert>
      ) : null}
      {campaign.status === 'SCHEDULED' && canManage ? (
        <Alert>
          This campaign is scheduled to send. To make changes, unschedule it first — it will return to Draft.
        </Alert>
      ) : null}

      <div className="flex flex-wrap gap-2">
        <Link href={`/campaigns/${campaign.id}/report`}>
          <Button type="button" variant="outline">
            View report
          </Button>
        </Link>
        {canManage ? (
          <>
            {campaign.status === 'DRAFT' && campaign.channel === 'WHATSAPP' ? (
              <Link href={`/campaigns/${campaign.id}/edit`}>
                <Button type="button">Edit draft</Button>
              </Link>
            ) : null}
            {campaign.status === 'SCHEDULED' ? (
              <Button type="button" onClick={() => runAction('unschedule')} disabled={busy}>
                Unschedule to edit
              </Button>
            ) : null}
            {['SCHEDULED', 'QUEUED', 'RUNNING'].includes(campaign.status) ? (
              <Button type="button" variant="outline" onClick={() => runAction('pause')} disabled={busy}>
                Pause
              </Button>
            ) : null}
            {campaign.status === 'PAUSED' ? (
              <Button type="button" onClick={() => runAction('resume')} disabled={busy}>
                Resume
              </Button>
            ) : null}
            {!['COMPLETED', 'CANCELLED'].includes(campaign.status) ? (
              <Button type="button" variant="ghost" onClick={() => runAction('cancel')} disabled={busy}>
                {campaign.status === 'DRAFT' ? 'Cancel draft' : 'Cancel'}
              </Button>
            ) : null}
            {campaign.channel === 'WHATSAPP' ? (
              <Button type="button" variant="outline" onClick={() => void handleDuplicate()} disabled={busy}>
                Duplicate
              </Button>
            ) : null}
            {campaign.status === 'DRAFT' ? (
              <Button type="button" variant="ghost" onClick={() => void handleDelete()} disabled={busy}>
                Delete draft
              </Button>
            ) : null}
          </>
        ) : null}
      </div>
    </div>
  );
}
