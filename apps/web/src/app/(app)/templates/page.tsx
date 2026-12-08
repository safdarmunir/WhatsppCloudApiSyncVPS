import { Building2 } from 'lucide-react';
import { EmptyState } from '@cloudvision/ui';
import { hasPermission, PERMISSIONS, type TemplateSummary } from '@cloudvision/shared';
import { getCurrentSession, requireApproved, serverApiFetch } from '@/lib/server-api';
import { TemplatesClient } from '@/components/templates/templates-client';
import { ConnectWhatsAppFirst } from '@/components/connect-whatsapp-first';

export default async function TemplatesPage() {
  const status = await requireApproved();
  const session = await getCurrentSession();
  const tenant = session?.tenant ?? null;

  if (!tenant) {
    return (
      <EmptyState
        icon={<Building2 className="h-8 w-8" />}
        title="No workspace selected"
        description="Choose a workspace from the sidebar to manage its message templates."
      />
    );
  }

  if (!status.bypassed && !status.whatsappConnected) {
    return (
      <ConnectWhatsAppFirst description="Connect a WhatsApp Business Account to sync and send approved templates." />
    );
  }

  const res = await serverApiFetch('/templates');
  const data = res.ok ? ((await res.json()) as { templates: TemplateSummary[] }) : { templates: [] };

  const canSync = hasPermission(tenant.role, PERMISSIONS.TEMPLATES_SYNC);
  const canSend = hasPermission(tenant.role, PERMISSIONS.MESSAGES_SEND);
  const canManage = hasPermission(tenant.role, PERMISSIONS.TEMPLATES_MANAGE);

  return (
    <TemplatesClient initialTemplates={data.templates} canSync={canSync} canSend={canSend} canManage={canManage} />
  );
}
