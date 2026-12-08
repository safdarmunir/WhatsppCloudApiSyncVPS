import { Building2 } from 'lucide-react';
import { EmptyState } from '@cloudvision/ui';
import { hasPermission, PERMISSIONS, type GroupSummary } from '@cloudvision/shared';
import { getCurrentSession, requireApproved, serverApiFetch } from '@/lib/server-api';
import { ImportWizard } from '@/components/contacts/import-wizard';
import { ConnectWhatsAppFirst } from '@/components/connect-whatsapp-first';

export default async function ContactsImportPage() {
  const status = await requireApproved();
  const session = await getCurrentSession();
  const tenant = session?.tenant ?? null;

  if (!tenant) {
    return (
      <EmptyState
        icon={<Building2 className="h-8 w-8" />}
        title="No workspace selected"
        description="Choose a workspace from the sidebar to import contacts."
      />
    );
  }

  if (!status.bypassed && !status.whatsappConnected) {
    return <ConnectWhatsAppFirst description="Connect a WhatsApp Business Account before importing contacts." />;
  }

  const canManage = hasPermission(tenant.role, PERMISSIONS.CONTACTS_MANAGE);
  if (!canManage) {
    return (
      <EmptyState
        icon={<Building2 className="h-8 w-8" />}
        title="You don't have permission to import contacts"
        description="Ask a workspace admin to import contacts on your behalf."
      />
    );
  }

  const res = await serverApiFetch('/groups');
  const groups: GroupSummary[] = res.ok ? ((await res.json()) as { groups: GroupSummary[] }).groups : [];

  return <ImportWizard initialGroups={groups} />;
}
