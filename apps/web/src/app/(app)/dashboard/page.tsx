import Link from 'next/link';
import {
  BarChart3,
  Building2,
  CalendarDays,
  CheckCircle2,
  Megaphone,
  MessageCircle,
  MessageSquare,
  Plug,
  Send,
  Smartphone,
  UserCog,
  Users,
  UsersRound,
} from 'lucide-react';
import { Badge, Card, CardContent, CardDescription, CardHeader, CardTitle } from '@cloudvision/ui';
import { hasPermission, PERMISSIONS, type SubscriptionStatus } from '@cloudvision/shared';
import {
  getBillingOverview,
  getCurrentSession,
  getDashboardSummary,
  getOnboardingStatus,
  getPlans,
} from '@/lib/server-api';
import { GettingStartedDashboard } from '@/components/dashboard/getting-started-dashboard';
import { OutboundUsageMeter } from '@/components/billing/outbound-usage-meter';
import { StatCard } from '@/components/dashboard/stat-card';
import { AudienceGrowthCard } from '@/components/dashboard/audience-growth-card';

function subscriptionBadgeVariant(status: SubscriptionStatus | null): 'success' | 'warning' | 'danger' | 'neutral' {
  if (status === 'ACTIVE' || status === 'TRIALING') return 'success';
  if (status === 'PENDING_APPROVAL' || status === 'PAST_DUE') return 'warning';
  if (status === 'SUSPENDED' || status === 'CANCELLED' || status === 'REJECTED') return 'danger';
  return 'neutral';
}

export default async function DashboardPage() {
  // Deliberately NOT requireApproved(): that helper redirects here, so the
  // dashboard gating itself would be an infinite redirect. This page is the
  // hub every state lands on, and it decides what to render rather than
  // sending the customer somewhere else.
  const [session, billing, onboarding] = await Promise.all([
    getCurrentSession(),
    getBillingOverview(),
    getOnboardingStatus(),
  ]);
  const status = onboarding ?? {
    currentStep: 'COMPLETED' as const,
    completedAt: null,
    bypassed: true,
    suspended: false,
    emailVerified: true,
    subscriptionStatus: null,
    planCode: null,
    planName: null,
    rejectionReason: null,
    whatsappConnected: false,
  };

  // An unentitled workspace gets the simple getting-started dashboard
  // instead of product metrics it cannot act on yet. `billing.entitled`
  // is the same ACTIVE/TRIALING/PAST_DUE rule the sidebar and the API use.
  //
  // NO_SUBSCRIPTION is intentionally unentitled: it is the state of every
  // brand-new signup, so it must stay gated. A null `billing` means the
  // overview read failed, not that the workspace is legacy — it fails open
  // for availability only, matching the sidebar.
  if (billing && !billing.entitled && !status.bypassed) {
    return (
      <GettingStartedDashboard
        displayName={session?.user.displayName ?? null}
        email={session?.user.email ?? ''}
        workspaceName={session?.tenant?.companyName ?? null}
        billing={billing}
      />
    );
  }

  const [plans, summary] = await Promise.all([getPlans(), getDashboardSummary()]);
  const user = session?.user;
  const tenant = session?.tenant ?? null;
  const plan = plans.find((p) => p.code === status.planCode) ?? null;

  const today = new Date();

  const stats: Array<{
    icon: typeof MessageSquare;
    label: string;
    value: number | null;
    subtitle?: string;
  }> = [
    { icon: MessageSquare, label: 'Messages', value: null, subtitle: 'Sent this month' },
    {
      icon: Send,
      label: 'Current Plan Messages',
      value: plan?.monthlyOutboundMessageLimit ?? null,
      subtitle: plan ? `${plan.name} plan limit` : 'No active plan',
    },
    { icon: MessageCircle, label: 'Chats', value: summary.conversationsTotal },
    { icon: Users, label: 'Contacts', value: summary.contactsTotal },
    { icon: UsersRound, label: 'Groups', value: summary.groupsTotal },
    { icon: Smartphone, label: 'Devices', value: null, subtitle: 'Connected devices' },
    { icon: Building2, label: 'Workspaces', value: summary.workspacesTotal },
    { icon: UserCog, label: 'Team Members', value: summary.teamMembersTotal },
  ];

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-xl font-semibold text-foreground">
            Welcome{user?.displayName ? `, ${user.displayName}` : ''}
          </h2>
          <p className="text-sm text-muted-foreground">Signed in as {user?.email}</p>
        </div>
        {tenant && hasPermission(tenant.role, PERMISSIONS.ANALYTICS_VIEW) ? (
          <Link
            href="/analytics"
            className="inline-flex h-9 items-center gap-2 rounded-md border border-border bg-background px-3 text-sm font-medium text-foreground transition-colors hover:bg-muted"
          >
            <BarChart3 className="h-4 w-4 text-emerald-600" aria-hidden="true" />
            View analytics
          </Link>
        ) : null}
      </div>

      {billing ? (
        <div className="rounded-xl border border-border bg-background p-5">
          <OutboundUsageMeter usage={billing.outboundMessages} />
        </div>
      ) : null}

      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        {stats.map((stat) => (
          <StatCard key={stat.label} {...stat} />
        ))}
      </div>

      <div className="grid gap-6 lg:grid-cols-3">
        <div className="lg:col-span-2">
          <AudienceGrowthCard />
        </div>

        <div className="space-y-4">
          <Card>
            <CardContent className="flex items-center gap-3 p-4">
              <span className="flex h-11 w-11 shrink-0 flex-col items-center justify-center rounded-lg bg-emerald-50 text-emerald-700">
                <CalendarDays className="h-5 w-5" />
              </span>
              <div>
                <p className="text-sm font-semibold text-foreground">
                  {today.toLocaleDateString(undefined, { weekday: 'long' })}
                </p>
                <p className="text-xs text-muted-foreground">
                  {today.toLocaleDateString(undefined, { month: 'long', day: 'numeric', year: 'numeric' })}
                </p>
              </div>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>Workspace</CardTitle>
              <CardDescription>The company you are currently acting as.</CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
              {tenant ? (
                <>
                  <div>
                    <p className="text-sm font-medium text-foreground">{tenant.companyName}</p>
                    <p className="text-xs text-muted-foreground">{tenant.organizationName}</p>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Badge variant="primary">{tenant.role.replace(/_/g, ' ')}</Badge>
                    {plan ? <Badge variant="neutral">{plan.name}</Badge> : null}
                    <Badge variant={subscriptionBadgeVariant(status.subscriptionStatus)}>
                      {status.subscriptionStatus ?? 'NONE'}
                    </Badge>
                  </div>
                </>
              ) : (
                <p className="text-sm text-muted-foreground">
                  No workspace selected yet. Use the switcher in the sidebar.
                </p>
              )}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>Scheduled campaigns</CardTitle>
              <CardDescription>Upcoming sends for this workspace.</CardDescription>
            </CardHeader>
            <CardContent>
              {summary.scheduledCampaigns && summary.scheduledCampaigns.length > 0 ? (
                <ul className="space-y-3">
                  {summary.scheduledCampaigns.map((campaign) => (
                    <li key={campaign.id} className="flex items-center gap-3">
                      <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-emerald-50 text-emerald-600">
                        <Megaphone className="h-4 w-4" />
                      </span>
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-sm font-medium text-foreground">{campaign.name}</p>
                        <p className="text-xs text-muted-foreground">
                          {campaign.scheduledAt
                            ? new Date(campaign.scheduledAt).toLocaleString(undefined, {
                                month: 'short',
                                day: 'numeric',
                                hour: 'numeric',
                                minute: '2-digit',
                              })
                            : 'Not scheduled'}
                        </p>
                      </div>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-sm text-muted-foreground">No campaigns scheduled right now.</p>
              )}
              <Link
                href="/campaigns"
                className="mt-4 inline-block text-sm font-medium text-emerald-700 hover:text-emerald-800"
              >
                View all campaigns
              </Link>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>WhatsApp Cloud API</CardTitle>
              <CardDescription>
                {status.whatsappConnected
                  ? 'Your WhatsApp Business Account is connected.'
                  : 'Connect your WhatsApp Business Account to start messaging.'}
              </CardDescription>
            </CardHeader>
            <CardContent>
              {status.whatsappConnected ? (
                <div className="flex items-center gap-2 text-sm font-medium text-emerald-700">
                  <CheckCircle2 className="h-4 w-4" />
                  Connected
                </div>
              ) : (
                <Link
                  href="/settings/integrations/whatsapp"
                  className="inline-flex h-9 items-center justify-center gap-2 rounded-md bg-emerald-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-emerald-700"
                >
                  <Plug className="h-4 w-4" />
                  Connect with Meta
                </Link>
              )}
            </CardContent>
          </Card>
        </div>
      </div>
    </div>
  );
}
