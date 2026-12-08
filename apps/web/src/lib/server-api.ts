import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import {
  hasPermission,
  PERMISSIONS,
  type BillingOverview,
  type CampaignSummary,
  type OnboardingStatus,
  type PaymentSubmissionSummary,
  type PlanSummary,
  type TenantContext,
  type WorkspaceSummary,
} from '@cloudvision/shared';
import { webEnv } from './env';

export interface SessionUser {
  id: string;
  email: string;
  displayName: string | null;
  isPlatformAdministrator: boolean;
  platformRole?: 'USER' | 'SUPER_ADMIN';
}

export interface SessionResponse {
  user: SessionUser;
  tenant: TenantContext | null;
}

/**
 * Server-only: fetches the internal API directly (not through the
 * /api/backend proxy), forwarding the browser's session cookie manually.
 * Only Server Components/Route Handlers may call this — it never runs in
 * the browser.
 */
export async function serverApiFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const cookieStore = await cookies();
  const cookieHeader = cookieStore.toString();

  return fetch(`${webEnv.apiInternalUrl}${path}`, {
    ...init,
    headers: {
      ...(init.headers ?? {}),
      cookie: cookieHeader,
    },
    cache: 'no-store',
  });
}

export async function getCurrentSession(): Promise<SessionResponse | null> {
  const res = await serverApiFetch('/auth/me');
  if (!res.ok) return null;
  return (await res.json()) as SessionResponse;
}

export async function getWorkspaces(): Promise<WorkspaceSummary[]> {
  const res = await serverApiFetch('/workspaces');
  if (!res.ok) return [];
  return (await res.json()) as WorkspaceSummary[];
}

export async function getPlans(): Promise<PlanSummary[]> {
  const res = await serverApiFetch('/plans');
  if (!res.ok) return [];
  const body = (await res.json()) as { plans: PlanSummary[] };
  return body.plans;
}

export async function getOnboardingStatus(): Promise<OnboardingStatus | null> {
  const res = await serverApiFetch('/onboarding/status');
  if (!res.ok) return null;
  return (await res.json()) as OnboardingStatus;
}

/**
 * Gates Dashboard, Team, Contacts, Inbox, Templates, and WhatsApp
 * Integration behind admin approval (see rule 7 of the Milestone 2 spec) —
 * every page that must not be reachable before approval calls this at the
 * top. /settings (account settings) deliberately never calls this, since
 * rule 6 keeps it reachable pre-approval. Returns the status so callers
 * that also need `whatsappConnected` (dashboard, inbox, contacts,
 * templates) don't have to fetch it twice.
 *
 * PLAN_SELECTION is the one step in this checklist only a billing-
 * authorized owner/admin can actually act on (POST /plans/select requires
 * BILLING_MANAGE). An existing team member without that permission has
 * nothing to complete here, so they proceed straight into the workspace
 * they already belong to instead of being funneled through a step they
 * can't finish. This is not a global bypass: PENDING_APPROVAL and REJECTED
 * — and every other step — still redirect every member of the workspace
 * exactly as before, and a billing-authorized user still sees the existing
 * plan-selection flow unchanged.
 */
/**
 * Redirects to /dashboard — not the old multi-step /onboarding flow. The
 * dashboard is now the hub a not-yet-active customer lands on: it shows
 * their subscription/payment state and links to the Subscription page. The
 * legacy /onboarding route still works for anyone who navigates to it
 * directly; nothing forces a customer through it any more.
 */
export async function requireApproved(): Promise<OnboardingStatus> {
  const status = await getOnboardingStatus();
  const effectiveStatus: OnboardingStatus = status ?? {
    currentStep: 'COMPLETED',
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

  if (effectiveStatus.bypassed || effectiveStatus.currentStep === 'COMPLETED') {
    return effectiveStatus;
  }

  if (effectiveStatus.currentStep === 'PLAN_SELECTION') {
    const session = await getCurrentSession();
    if (!hasPermission(session?.tenant?.role, PERMISSIONS.BILLING_MANAGE)) {
      return effectiveStatus;
    }
  }

  redirect('/dashboard');
}

/**
 * The workspace's manual-payment/subscription state. Best-effort: a failed
 * read returns null so the dashboard and shell still render rather than
 * erroring out.
 */
export async function getBillingOverview(): Promise<BillingOverview | null> {
  const res = await serverApiFetch('/billing/overview');
  if (!res.ok) return null;
  const body = (await res.json().catch(() => null)) as { overview?: BillingOverview } | null;
  return body?.overview ?? null;
}

/** Plans a customer may choose and pay for, straight from the API. */
export async function getBillingHistory(): Promise<PaymentSubmissionSummary[]> {
  const res = await serverApiFetch('/billing/payments');
  if (!res.ok) return [];
  const body = (await res.json().catch(() => null)) as
    | { submissions?: PaymentSubmissionSummary[] }
    | null;
  return body?.submissions ?? [];
}

export interface DashboardSummary {
  contactsTotal: number | null;
  groupsTotal: number | null;
  conversationsTotal: number | null;
  teamMembersTotal: number | null;
  workspacesTotal: number | null;
  scheduledCampaigns: CampaignSummary[] | null;
}

/**
 * Dashboard widgets are read-only consumers of endpoints that already exist
 * for their own pages (Contacts, Groups, Inbox, Team, Campaigns) — each
 * fetch is independently best-effort (null on failure, e.g. the viewer
 * lacks that module's permission) so one missing permission never blanks
 * the rest of the dashboard.
 */
export async function getDashboardSummary(): Promise<DashboardSummary> {
  const [contactsRes, groupsRes, conversationsRes, teamStatsRes, workspacesRes, campaignsRes] =
    await Promise.all([
      serverApiFetch('/contacts?pageSize=1'),
      serverApiFetch('/groups'),
      serverApiFetch('/inbox/conversations'),
      serverApiFetch('/team/stats'),
      serverApiFetch('/workspaces'),
      serverApiFetch('/campaigns?status=SCHEDULED&pageSize=5'),
    ]);

  const contacts = contactsRes.ok ? ((await contactsRes.json()) as { total: number }) : null;
  const groups = groupsRes.ok ? ((await groupsRes.json()) as unknown[]) : null;
  const conversations = conversationsRes.ok ? ((await conversationsRes.json()) as unknown[]) : null;
  const teamStats = teamStatsRes.ok
    ? ((await teamStatsRes.json()) as { totalMembers: number })
    : null;
  const workspaces = workspacesRes.ok ? ((await workspacesRes.json()) as unknown[]) : null;
  const campaigns = campaignsRes.ok
    ? ((await campaignsRes.json()) as { campaigns: CampaignSummary[] })
    : null;

  return {
    contactsTotal: contacts?.total ?? null,
    groupsTotal: groups?.length ?? null,
    conversationsTotal: conversations?.length ?? null,
    teamMembersTotal: teamStats?.totalMembers ?? null,
    workspacesTotal: workspaces?.length ?? null,
    scheduledCampaigns: campaigns?.campaigns ?? null,
  };
}
