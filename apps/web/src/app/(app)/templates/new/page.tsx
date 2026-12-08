import { Building2 } from 'lucide-react';
import { EmptyState } from '@cloudvision/ui';
import { hasPermission, PERMISSIONS, type WhatsAppConnectionSummary } from '@cloudvision/shared';
import { getCurrentSession, requireApproved, serverApiFetch } from '@/lib/server-api';
import { CreateTemplateWizard } from '@/components/templates/create-template-wizard';

export default async function NewTemplatePage() {
  await requireApproved();
  const session = await getCurrentSession();
  const tenant = session?.tenant ?? null;

  if (!tenant) {
    return (
      <EmptyState
        icon={<Building2 className="h-8 w-8" />}
        title="No workspace selected"
        description="Choose a workspace from the sidebar to create a template."
      />
    );
  }

  const canManage = hasPermission(tenant.role, PERMISSIONS.TEMPLATES_MANAGE);
  if (!canManage) {
    return (
      <EmptyState
        icon={<Building2 className="h-8 w-8" />}
        title="You don't have permission to create templates"
        description="Ask a workspace admin or owner to create this template."
      />
    );
  }

  const connectionRes = await serverApiFetch('/whatsapp/connection');
  const connection: WhatsAppConnectionSummary | null = connectionRes.ok
    ? ((await connectionRes.json()) as { connection: WhatsAppConnectionSummary | null }).connection
    : null;

  return <CreateTemplateWizard connection={connection} />;
}
