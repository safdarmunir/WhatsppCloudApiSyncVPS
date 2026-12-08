import { Building2 } from 'lucide-react';
import { EmptyState } from '@cloudvision/ui';
import { hasPermission, PERMISSIONS, type TeamMemberSummary, type TeamStatsSummary, type WorkspaceSummary } from '@cloudvision/shared';
import { getCurrentSession, getWorkspaces, requireApproved, serverApiFetch } from '@/lib/server-api';
import { TeamClient } from '@/components/team/team-client';

export default async function TeamPage() {
  await requireApproved();
  const session = await getCurrentSession();
  const tenant = session?.tenant ?? null;

  if (!tenant) {
    return (
      <EmptyState
        icon={<Building2 className="h-8 w-8" />}
        title="No workspace selected"
        description="Select a workspace from the sidebar to see its team."
      />
    );
  }

  const canManage = hasPermission(tenant.role, PERMISSIONS.TEAM_MANAGE);

  const [membersRes, statsRes, workspaces] = await Promise.all([
    serverApiFetch('/team/members'),
    serverApiFetch('/team/stats'),
    getWorkspaces() as Promise<WorkspaceSummary[]>,
  ]);

  const initialMembers = membersRes.ok
    ? ((await membersRes.json()) as { members: TeamMemberSummary[] }).members
    : [];
  const initialStats: TeamStatsSummary = statsRes.ok
    ? ((await statsRes.json()) as TeamStatsSummary)
    : { totalMembers: 0, last30DaysMembers: 0, totalWorkspaces: 0 };

  return (
    <TeamClient
      initialMembers={initialMembers}
      initialStats={initialStats}
      workspaces={workspaces}
      currentUserId={session!.user.id}
      currentCompanyId={tenant.companyId}
      canManage={canManage}
    />
  );
}
