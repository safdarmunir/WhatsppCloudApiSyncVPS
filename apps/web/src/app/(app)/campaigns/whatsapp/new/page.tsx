import { Building2 } from 'lucide-react';
import { EmptyState } from '@cloudvision/ui';
import {
  hasPermission,
  PERMISSIONS,
  type CampaignSettingsSummary,
  type GroupSummary,
  type TemplateSummary,
} from '@cloudvision/shared';
import type { WhatsAppConnectionSummary } from '@cloudvision/shared';
import { getCurrentSession, requireApproved, serverApiFetch } from '@/lib/server-api';
import { WhatsAppCampaignWizard } from '@/components/campaigns/whatsapp-campaign-wizard';

export default async function NewWhatsAppCampaignPage() {
  await requireApproved();
  const session = await getCurrentSession();
  const tenant = session?.tenant ?? null;

  if (!tenant) {
    return (
      <EmptyState
        icon={<Building2 className="h-8 w-8" />}
        title="No workspace selected"
        description="Choose a workspace from the sidebar to create a campaign."
      />
    );
  }

  const canManage = hasPermission(tenant.role, PERMISSIONS.CAMPAIGNS_MANAGE);
  if (!canManage) {
    return (
      <EmptyState
        icon={<Building2 className="h-8 w-8" />}
        title="You don't have permission to create campaigns"
        description="Ask a workspace admin or owner to create this campaign."
      />
    );
  }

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

  return <WhatsAppCampaignWizard groups={groups} templates={templates} connection={connection} settings={settings} />;
}
