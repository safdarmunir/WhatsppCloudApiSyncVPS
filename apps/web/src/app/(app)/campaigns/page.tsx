import { Building2 } from 'lucide-react';
import { EmptyState } from '@cloudvision/ui';
import { hasPermission, PERMISSIONS, type CampaignChannel, type CampaignListResult } from '@cloudvision/shared';
import { getCurrentSession, requireApproved, serverApiFetch } from '@/lib/server-api';
import { CampaignsClient } from '@/components/campaigns/campaigns-client';

function parseChannel(value: string | undefined): CampaignChannel | undefined {
  return value === 'WHATSAPP' || value === 'EMAIL' ? value : undefined;
}

export default async function CampaignsPage({
  searchParams,
}: {
  searchParams: Promise<{ channel?: string }>;
}) {
  // Deliberately no requireApproved()-driven WhatsApp-connection gate here
  // (unlike Contacts/Inbox/Templates) — campaign drafts must be creatable
  // even before any WhatsApp connection or email sender exists.
  await requireApproved();
  const session = await getCurrentSession();
  const tenant = session?.tenant ?? null;
  const params = await searchParams;
  const channel = parseChannel(params.channel);

  if (!tenant) {
    return (
      <EmptyState
        icon={<Building2 className="h-8 w-8" />}
        title="No workspace selected"
        description="Choose a workspace from the sidebar to see its campaigns."
      />
    );
  }

  const canManage = hasPermission(tenant.role, PERMISSIONS.CAMPAIGNS_MANAGE);

  const query = new URLSearchParams({ page: '1', pageSize: '20' });
  if (channel) query.set('channel', channel);

  const res = await serverApiFetch(`/campaigns?${query.toString()}`);
  const initial: CampaignListResult = res.ok
    ? ((await res.json()) as CampaignListResult)
    : { campaigns: [], total: 0, page: 1, pageSize: 20 };

  return <CampaignsClient initial={initial} canManage={canManage} initialChannel={channel} />;
}
