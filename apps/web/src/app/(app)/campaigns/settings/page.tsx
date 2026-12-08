import { Building2 } from 'lucide-react';
import { EmptyState } from '@cloudvision/ui';
import {
  hasPermission,
  PERMISSIONS,
  type CampaignSettingsSummary,
  type GroupSummary,
  type WhatsAppConnectionSummary,
} from '@cloudvision/shared';
import { getCurrentSession, requireApproved, serverApiFetch } from '@/lib/server-api';
import { CampaignSettingsClient } from '@/components/campaigns/campaign-settings-client';

export default async function CampaignSettingsPage() {
  await requireApproved();
  const session = await getCurrentSession();
  const tenant = session?.tenant ?? null;

  if (!tenant) {
    return (
      <EmptyState
        icon={<Building2 className="h-8 w-8" />}
        title="No workspace selected"
        description="Choose a workspace from the sidebar to manage campaign settings."
      />
    );
  }

  const canManage = hasPermission(tenant.role, PERMISSIONS.CAMPAIGNS_MANAGE);
  if (!canManage) {
    return (
      <EmptyState
        icon={<Building2 className="h-8 w-8" />}
        title="You don't have permission to manage campaign settings"
        description="Ask a workspace admin or owner for access."
      />
    );
  }

  const [settingsRes, groupsRes, connectionRes] = await Promise.all([
    serverApiFetch('/campaigns/settings'),
    serverApiFetch('/groups'),
    serverApiFetch('/whatsapp/connection'),
  ]);
  const settings = (await settingsRes.json()) as { settings: CampaignSettingsSummary };
  const groups: GroupSummary[] = groupsRes.ok ? ((await groupsRes.json()) as { groups: GroupSummary[] }).groups : [];
  const connection: WhatsAppConnectionSummary | null = connectionRes.ok
    ? ((await connectionRes.json()) as { connection: WhatsAppConnectionSummary | null }).connection
    : null;

  return <CampaignSettingsClient initial={settings.settings} groups={groups} connection={connection} />;
}
