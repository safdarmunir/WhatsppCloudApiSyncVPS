import { BarChart3, Building2 } from 'lucide-react';
import { EmptyState } from '@cloudvision/ui';
import { hasPermission, PERMISSIONS } from '@cloudvision/shared';
import { getCurrentSession, requireApproved } from '@/lib/server-api';
import { AnalyticsClient } from '@/components/analytics/analytics-client';

export default async function AnalyticsPage() {
  await requireApproved();
  const session = await getCurrentSession();
  const tenant = session?.tenant ?? null;

  if (!tenant) {
    return (
      <EmptyState
        icon={<Building2 className="h-8 w-8" />}
        title="No workspace selected"
        description="Choose a workspace from the sidebar to see its analytics."
      />
    );
  }

  // Presentation only — every analytics endpoint enforces the same
  // permission server-side.
  if (!hasPermission(tenant.role, PERMISSIONS.ANALYTICS_VIEW)) {
    return (
      <EmptyState
        icon={<BarChart3 className="h-8 w-8" />}
        title="Analytics is not available for your role"
        description="Ask a workspace admin if you need access to reporting."
      />
    );
  }

  // The page is dynamic (session cookie), so useSearchParams resolves during
  // server rendering and needs no Suspense boundary of its own.
  return <AnalyticsClient canExport={hasPermission(tenant.role, PERMISSIONS.ANALYTICS_EXPORT)} />;
}
