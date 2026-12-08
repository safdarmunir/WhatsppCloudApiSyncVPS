import type {
  AdminMetrics,
  AdminPaymentSubmissionRow,
  AdminWorkspaceListResult,
  AdminWorkspaceRow,
} from '@cloudvision/shared';
import { getPlans, serverApiFetch } from '@/lib/server-api';
import { AdminDashboardClient } from './admin-dashboard-client';
import { PendingApplicationsSection } from './pending-applications-section';
import { PaymentReviewSection } from './payment-review-section';
import { OutboundQuotaSection } from './outbound-quota-section';
import { PlansCatalogSection } from './plans-catalog-section';

export default async function AdminDashboardPage() {
  const [metricsRes, applicationsRes, workspacesRes, paymentsRes, plans] = await Promise.all([
    serverApiFetch('/admin/metrics'),
    serverApiFetch('/admin/applications'),
    serverApiFetch('/admin/workspaces?page=1&pageSize=20'),
    serverApiFetch('/admin/payments?page=1&pageSize=50'),
    getPlans(),
  ]);

  const metrics = (await metricsRes.json()) as AdminMetrics;
  const applications = (await applicationsRes.json()) as { applications: AdminWorkspaceRow[] };
  const workspaces = (await workspacesRes.json()) as AdminWorkspaceListResult;
  const payments = paymentsRes.ok
    ? ((await paymentsRes.json()) as { submissions: AdminPaymentSubmissionRow[] })
    : { submissions: [] };

  return (
    <div className="space-y-8">
      <MetricsGrid metrics={metrics} />
      <PlansCatalogSection plans={plans} />
      <PaymentReviewSection initialSubmissions={payments.submissions} />
      <OutboundQuotaSection
        workspaces={workspaces.workspaces.map((w) => ({
          companyId: w.companyId,
          companyName: w.workspaceName,
        }))}
      />
      <PendingApplicationsSection initialApplications={applications.applications} plans={plans} />
      <AdminDashboardClient initialWorkspaces={workspaces} plans={plans} />
    </div>
  );
}

function MetricsGrid({ metrics }: { metrics: AdminMetrics }) {
  const cards: Array<{ label: string; value: number | string }> = [
    { label: 'Total users', value: metrics.totalUsers },
    { label: 'Total workspaces', value: metrics.totalWorkspaces },
    { label: 'Pending approval', value: metrics.pendingApprovalSubscriptions },
    { label: 'Active subscriptions', value: metrics.activeSubscriptions },
    { label: 'Suspended subscriptions', value: metrics.suspendedSubscriptions },
    { label: 'Connected WhatsApp accounts', value: metrics.connectedWhatsappAccounts },
  ];

  return (
    <div>
      <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-6">
        {cards.map((card) => (
          <div key={card.label} className="rounded-xl border border-border bg-background p-4">
            <p className="text-2xl font-semibold">{card.value}</p>
            <p className="text-xs text-muted-foreground">{card.label}</p>
          </div>
        ))}
      </div>
      {metrics.usersByPlan.length > 0 ? (
        <div className="mt-4 flex flex-wrap gap-2">
          {metrics.usersByPlan.map((row) => (
            <span
              key={row.planCode}
              className="rounded-full border border-border bg-background px-3 py-1 text-xs text-muted-foreground"
            >
              {row.planName}: {row.count}
            </span>
          ))}
        </div>
      ) : null}
    </div>
  );
}
