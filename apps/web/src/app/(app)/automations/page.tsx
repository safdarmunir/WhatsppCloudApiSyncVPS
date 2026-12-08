import { Building2 } from 'lucide-react';
import { EmptyState } from '@cloudvision/ui';
import { hasPermission, PERMISSIONS, type AutomationListResult } from '@cloudvision/shared';
import { getCurrentSession, requireApproved, serverApiFetch } from '@/lib/server-api';
import { AutomationsClient } from '@/components/automations/automations-client';

export default async function AutomationsPage() {
  await requireApproved();
  const session = await getCurrentSession();
  const tenant = session?.tenant ?? null;

  if (!tenant) {
    return (
      <EmptyState
        icon={<Building2 className="h-8 w-8" />}
        title="No workspace selected"
        description="Choose a workspace from the sidebar to see its automations."
      />
    );
  }

  const res = await serverApiFetch('/automations');
  const initial: AutomationListResult = res.ok
    ? ((await res.json()) as AutomationListResult)
    : { automations: [], total: 0, page: 1, pageSize: 20, limit: { limit: 0, used: 0, remaining: 0 } };

  return <AutomationsClient initial={initial} canManage={hasPermission(tenant.role, PERMISSIONS.AUTOMATIONS_MANAGE)} />;
}
