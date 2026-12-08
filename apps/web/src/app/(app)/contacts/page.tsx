import { Building2 } from 'lucide-react';
import { EmptyState } from '@cloudvision/ui';
import {
  hasPermission,
  PERMISSIONS,
  type ContactListResult,
  type ContactUsageSummary,
  type GroupSummary,
} from '@cloudvision/shared';
import { getCurrentSession, requireApproved, serverApiFetch } from '@/lib/server-api';
import { ContactsClient } from '@/components/contacts/contacts-client';
import { ConnectWhatsAppFirst } from '@/components/connect-whatsapp-first';

export default async function ContactsPage() {
  const status = await requireApproved();
  const session = await getCurrentSession();
  const tenant = session?.tenant ?? null;

  if (!tenant) {
    return (
      <EmptyState
        icon={<Building2 className="h-8 w-8" />}
        title="No workspace selected"
        description="Choose a workspace from the sidebar to see its contacts."
      />
    );
  }

  if (!status.bypassed && !status.whatsappConnected) {
    return (
      <ConnectWhatsAppFirst description="Connect a WhatsApp Business Account to start building your contact list." />
    );
  }

  const [contactsRes, groupsRes, usageRes] = await Promise.all([
    serverApiFetch('/contacts?page=1&pageSize=20'),
    serverApiFetch('/groups'),
    serverApiFetch('/contacts/usage'),
  ]);
  const initial: ContactListResult = contactsRes.ok
    ? ((await contactsRes.json()) as ContactListResult)
    : { contacts: [], total: 0, page: 1, pageSize: 20 };
  const initialGroups: GroupSummary[] = groupsRes.ok
    ? ((await groupsRes.json()) as { groups: GroupSummary[] }).groups
    : [];
  // A usage read that fails simply hides the meter — it must never take the
  // Contacts page down with it.
  const initialUsage: ContactUsageSummary | null = usageRes.ok
    ? ((await usageRes.json()) as { usage: ContactUsageSummary }).usage
    : null;

  const canManage = hasPermission(tenant.role, PERMISSIONS.CONTACTS_MANAGE);

  return (
    <ContactsClient
      initial={initial}
      initialGroups={initialGroups}
      initialUsage={initialUsage}
      canManage={canManage}
    />
  );
}
