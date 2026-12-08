import { Building2 } from 'lucide-react';
import { EmptyState } from '@cloudvision/ui';
import { hasPermission, PERMISSIONS } from '@cloudvision/shared';
import { getBillingOverview, getCurrentSession, getPlans } from '@/lib/server-api';
import { SubscriptionClient } from '@/components/billing/subscription-client';
import { OutboundUsageMeter } from '@/components/billing/outbound-usage-meter';

/**
 * Deliberately does NOT call requireApproved(): paying is how a workspace
 * becomes approved, so this page has to be reachable before it is.
 */
export default async function SubscriptionPage() {
  const [session, plans, overview] = await Promise.all([
    getCurrentSession(),
    getPlans(),
    getBillingOverview(),
  ]);
  const tenant = session?.tenant ?? null;

  if (!tenant || !overview) {
    return (
      <EmptyState
        icon={<Building2 className="h-8 w-8" />}
        title="No workspace selected"
        description="Choose a workspace from the sidebar to manage its subscription."
      />
    );
  }

  return (
    <div className="mx-auto max-w-5xl space-y-6">
      <div>
        <h2 className="text-xl font-semibold tracking-tight text-foreground">Subscription</h2>
        <p className="text-sm text-muted-foreground">
          Choose a plan, send the payment, and upload your receipt. Every payment is verified by our
          team — there is no automatic card payment.
        </p>
      </div>
      <div className="rounded-xl border border-border bg-card p-5">
        <OutboundUsageMeter usage={overview.outboundMessages} />
      </div>
      <SubscriptionClient
        plans={plans}
        overview={overview}
        canManage={hasPermission(tenant.role, PERMISSIONS.BILLING_MANAGE)}
      />
    </div>
  );
}
