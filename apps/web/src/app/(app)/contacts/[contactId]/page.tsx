import { Building2 } from 'lucide-react';
import { notFound } from 'next/navigation';
import { EmptyState } from '@cloudvision/ui';
import {
  hasPermission,
  PERMISSIONS,
  type ContactCampaignHistoryResult,
  type ContactSummary,
} from '@cloudvision/shared';
import { getCurrentSession, requireApproved, serverApiFetch } from '@/lib/server-api';
import { ContactProfileClient } from '@/components/contacts/contact-profile-client';
import { ConnectWhatsAppFirst } from '@/components/connect-whatsapp-first';

export default async function ContactProfilePage({
  params,
}: {
  params: Promise<{ contactId: string }>;
}) {
  const status = await requireApproved();
  const session = await getCurrentSession();
  const { contactId } = await params;
  const tenant = session?.tenant ?? null;

  if (!tenant) {
    return (
      <EmptyState
        icon={<Building2 className="h-8 w-8" />}
        title="No workspace selected"
        description="Choose a workspace from the sidebar to see this contact."
      />
    );
  }

  if (!status.bypassed && !status.whatsappConnected) {
    return (
      <ConnectWhatsAppFirst description="Connect a WhatsApp Business Account to start building your contact list." />
    );
  }

  const contactRes = await serverApiFetch(`/contacts/${contactId}`);
  if (!contactRes.ok) {
    notFound();
  }
  const { contact } = (await contactRes.json()) as { contact: ContactSummary };

  const historyRes = await serverApiFetch(`/contacts/${contactId}/campaign-history`);
  const campaignHistory: ContactCampaignHistoryResult = historyRes.ok
    ? ((await historyRes.json()) as { history: ContactCampaignHistoryResult }).history
    : { items: [], total: 0 };

  const canManageContacts = hasPermission(tenant.role, PERMISSIONS.CONTACTS_MANAGE);
  const canViewInbox = hasPermission(tenant.role, PERMISSIONS.INBOX_VIEW);
  const canReply = hasPermission(tenant.role, PERMISSIONS.INBOX_REPLY);

  return (
    <ContactProfileClient
      initialContact={contact}
      campaignHistory={campaignHistory}
      canManageContacts={canManageContacts}
      canViewInbox={canViewInbox}
      canReply={canReply}
    />
  );
}
