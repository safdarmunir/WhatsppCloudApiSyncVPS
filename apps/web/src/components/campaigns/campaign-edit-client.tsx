'use client';

import * as React from 'react';
import Link from 'next/link';
import { ArrowLeft } from 'lucide-react';
import { Alert, Button, Card, CardContent, CardFooter, CardHeader, CardTitle, EmptyState } from '@cloudvision/ui';
import type {
  CampaignDetail,
  CampaignSettingsSummary,
  GroupSummary,
  TemplateSummary,
  WhatsAppConnectionSummary,
} from '@cloudvision/shared';
import { WhatsAppCampaignWizard } from './whatsapp-campaign-wizard';

export interface CampaignEditClientProps {
  campaign: CampaignDetail;
  whatsapp?: {
    groups: GroupSummary[];
    templates: TemplateSummary[];
    connection: WhatsAppConnectionSummary | null;
    settings?: CampaignSettingsSummary;
  };
}

async function callApi<T>(path: string): Promise<T> {
  const res = await fetch(`/api/backend${path}`, { method: 'POST' });
  const json = (await res.json().catch(() => null)) as (T & { message?: string }) | null;
  if (!res.ok) throw new Error(json?.message ?? 'Request failed.');
  return json as T;
}

/** Everything except DRAFT (editable directly) and SCHEDULED (editable after an explicit Unschedule). */
const UNEDITABLE_STATUSES = new Set(['QUEUED', 'RUNNING', 'PAUSED', 'COMPLETED', 'FAILED', 'CANCELLED']);

/**
 * Routes a campaign to the right editing experience by status: DRAFT reopens
 * directly in the matching channel wizard (pre-filled via `initialCampaign`);
 * SCHEDULED requires an explicit "Unschedule" action first (the API rejects
 * editing a SCHEDULED campaign outright — see CampaignsService.updateDraft);
 * everything else is read-only here.
 */
export function CampaignEditClient({ campaign: initial, whatsapp }: CampaignEditClientProps) {
  const [campaign, setCampaign] = React.useState(initial);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  if (campaign.channel === 'EMAIL') {
    return (
      <EmptyState
        title="Email campaigns are no longer supported"
        description="This platform is now WhatsApp-only. This campaign's details are still viewable, but it can no longer be edited, duplicated, or sent."
        action={
          <Link href={`/campaigns/${campaign.id}`}>
            <Button type="button" variant="outline">
              Back to campaign
            </Button>
          </Link>
        }
      />
    );
  }

  async function handleUnschedule() {
    setError(null);
    setBusy(true);
    try {
      const result = await callApi<{ campaign: CampaignDetail }>(`/campaigns/${campaign.id}/unschedule`);
      setCampaign(result.campaign);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to unschedule this campaign.');
    } finally {
      setBusy(false);
    }
  }

  if (campaign.status === 'SCHEDULED') {
    return (
      <div className="max-w-2xl space-y-4">
        <Link
          href={`/campaigns/${campaign.id}`}
          className="mb-1 inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
        >
          <ArrowLeft className="h-3.5 w-3.5" />
          Back to campaign
        </Link>
        <Card>
          <CardHeader>
            <CardTitle>Unschedule to edit &quot;{campaign.name}&quot;</CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            {error ? <Alert>{error}</Alert> : null}
            <p className="text-sm text-muted-foreground">
              This campaign is scheduled to send
              {campaign.scheduledAt ? ` on ${new Date(campaign.scheduledAt).toLocaleString()}` : ''}. Unschedule it to
              make changes — it will return to Draft, and you&apos;ll need to schedule or send it again when
              you&apos;re done editing.
            </p>
          </CardContent>
          <CardFooter className="flex gap-2">
            <Button type="button" onClick={handleUnschedule} disabled={busy}>
              {busy ? 'Unscheduling…' : 'Unschedule campaign'}
            </Button>
            <Link href={`/campaigns/${campaign.id}`}>
              <Button type="button" variant="ghost" disabled={busy}>
                Cancel
              </Button>
            </Link>
          </CardFooter>
        </Card>
      </div>
    );
  }

  if (UNEDITABLE_STATUSES.has(campaign.status)) {
    return (
      <EmptyState
        title="This campaign can't be edited"
        description={`It is currently ${campaign.status}. Only draft campaigns can be edited.`}
        action={
          <Link href={`/campaigns/${campaign.id}`}>
            <Button type="button" variant="outline">
              Back to campaign
            </Button>
          </Link>
        }
      />
    );
  }

  if (campaign.channel === 'WHATSAPP' && whatsapp) {
    return (
      <WhatsAppCampaignWizard
        groups={whatsapp.groups}
        templates={whatsapp.templates}
        connection={whatsapp.connection}
        settings={whatsapp.settings}
        initialCampaign={campaign}
      />
    );
  }

  return null;
}
