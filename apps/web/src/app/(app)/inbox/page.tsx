import { Building2 } from 'lucide-react';
import { EmptyState } from '@cloudvision/ui';
import { hasPermission, PERMISSIONS, type ConversationSummary } from '@cloudvision/shared';

interface ConversationPage {
  conversations: ConversationSummary[];
  total: number;
  page: number;
  pageSize: number;
  counts: { open: number; unread: number; pending: number; resolved: number };
}
import { getCurrentSession, requireApproved, serverApiFetch } from '@/lib/server-api';
import { TeamInboxClient } from '@/components/inbox/team-inbox-client';

/** Mirrors GET /team/members — the same list the assignee selector uses. */
interface TeamMember {
  userId: string;
  email: string;
  displayName: string | null;
  role: string;
  joinedAt: string;
}
import { ConnectWhatsAppFirst } from '@/components/connect-whatsapp-first';

export default async function InboxPage() {
  const status = await requireApproved();
  const session = await getCurrentSession();
  const tenant = session?.tenant ?? null;

  if (!tenant) {
    return (
      <EmptyState
        icon={<Building2 className="h-8 w-8" />}
        title="No workspace selected"
        description="Choose a workspace from the sidebar to see its conversations."
      />
    );
  }

  if (!status.bypassed && !status.whatsappConnected) {
    return (
      <ConnectWhatsAppFirst description="Connect a WhatsApp Business Account to start sending and receiving messages." />
    );
  }

  // The first page only; the client pages and filters everything else
  // server-side from here.
  const res = await serverApiFetch('/inbox/conversations?view=open');
  const initial: ConversationPage = res.ok
    ? ((await res.json()) as ConversationPage)
    : {
        conversations: [],
        total: 0,
        page: 1,
        pageSize: 30,
        counts: { open: 0, unread: 0, pending: 0, resolved: 0 },
      };

  const canReply = hasPermission(tenant.role, PERMISSIONS.INBOX_REPLY);
  const canEditCrm = hasPermission(tenant.role, PERMISSIONS.INBOX_CRM);

  // Reuses the existing Team member list (GET /team/members) so the
  // assignee selector is never a second, parallel member-listing API.
  const membersRes = await serverApiFetch('/team/members');
  const members = membersRes.ok ? ((await membersRes.json()) as { members: TeamMember[] }).members : [];

  return (
    <TeamInboxClient
      initial={initial}
      members={members.map((member) => ({
        userId: member.userId,
        displayName: member.displayName,
        email: member.email,
      }))}
      canReply={canReply}
      canEditCrm={canEditCrm}
      canSendTemplate={hasPermission(tenant.role, PERMISSIONS.MESSAGES_SEND)}
    />
  );
}
