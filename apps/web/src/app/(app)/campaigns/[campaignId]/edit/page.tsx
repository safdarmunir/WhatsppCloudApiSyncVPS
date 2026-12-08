import { notFound } from 'next/navigation';
import { Building2 } from 'lucide-react';
import { EmptyState } from '@cloudvision/ui';
import {
  hasPermission,
  PERMISSIONS,
  type CampaignDetail,
  type CampaignSettingsSummary,
  type GroupSummary,
  type TemplateSummary,
  type WhatsAppConnectionSummary,
} from '@cloudvision/shared';
import { getCurrentSession, requireApproved, serverApiFetch } from '@/lib/server-api';
import { CampaignEditClient } from '@/components/campaigns/campaign-edit-client';

export default async function EditCampaignPage({
  params,
}: {
  params: Promise<{ campaignId: string }>;
}) {
  await requireApproved();
  const session = await getCurrentSession();
  const tenant = session?.tenant ?? null;
  const { campaignId } = await params;

  if (!tenant) {
    return (
      <EmptyState
        icon={<Building2 className="h-8 w-8" />}
        title="No workspace selected"
        description="Choose a workspace from the sidebar to edit this campaign."
      />
    );
  }

  const canManage = hasPermission(tenant.role, PERMISSIONS.CAMPAIGNS_MANAGE);
  if (!canManage) {
    return (
      <EmptyState
        icon={<Building2 className="h-8 w-8" />}
        title="You don't have permission to edit campaigns"
        description="Ask a workspace admin or owner to edit this campaign."
      />
    );
  }

  const campaignRes = await serverApiFetch(`/campaigns/${campaignId}`);
  if (!campaignRes.ok) {
    notFound();
  }
  const { campaign } = (await campaignRes.json()) as { campaign: CampaignDetail };

  if (campaign.channel === 'WHATSAPP') {
    const [groupsRes, templatesRes, connectionRes, settingsRes] = await Promise.all([
      serverApiFetch('/groups'),
      serverApiFetch('/templates'),
      serverApiFetch('/whatsapp/connection'),
      serverApiFetch('/campaigns/settings'),
    ]);
    const groups: GroupSummary[] = groupsRes.ok ? ((await groupsRes.json()) as { groups: GroupSummary[] }).groups : [];
    const templates: TemplateSummary[] = templatesRes.ok
      ? ((await templatesRes.json()) as { templates: TemplateSummary[] }).templates
      : [];
    const connection: WhatsAppConnectionSummary | null = connectionRes.ok
      ? ((await connectionRes.json()) as { connection: WhatsAppConnectionSummary | null }).connection
      : null;
    const settings: CampaignSettingsSummary | undefined = settingsRes.ok
      ? ((await settingsRes.json()) as { settings: CampaignSettingsSummary }).settings
      : undefined;

    return <CampaignEditClient campaign={campaign} whatsapp={{ groups, templates, connection, settings }} />;
  }

  // Email campaigns were removed — CampaignEditClient renders a
  // "no longer supported" state for any other channel with no extra data.
  return <CampaignEditClient campaign={campaign} />;
}
