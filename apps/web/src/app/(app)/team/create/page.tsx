import { Building2, ShieldAlert } from 'lucide-react';
import { EmptyState } from '@cloudvision/ui';
import { hasPermission, PERMISSIONS, type WorkspaceSummary } from '@cloudvision/shared';
import { getCurrentSession, getWorkspaces, requireApproved } from '@/lib/server-api';
import { CreateMemberForm } from '@/components/team/create-member-form';

export default async function CreateTeamMemberPage() {
  await requireApproved();
  const session = await getCurrentSession();
  const tenant = session?.tenant ?? null;

  if (!tenant) {
    return (
      <EmptyState
        icon={<Building2 className="h-8 w-8" />}
        title="No workspace selected"
        description="Select a workspace from the sidebar first."
      />
    );
  }

  const canManage = hasPermission(tenant.role, PERMISSIONS.TEAM_MANAGE);
  if (!canManage) {
    return (
      <EmptyState
        icon={<ShieldAlert className="h-8 w-8" />}
        title="You don't have permission to create team members"
        description="Ask a Company Admin or Organization Owner in this workspace."
      />
    );
  }

  const workspaces = (await getWorkspaces()) as WorkspaceSummary[];

  return <CreateMemberForm workspaces={workspaces} currentCompanyId={tenant.companyId} />;
}
