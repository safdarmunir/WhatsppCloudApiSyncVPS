/**
 * TRIALING is retained only for type-fidelity with the Postgres enum (which
 * still contains pre-existing rows from before the Milestone 2
 * admin-approval flow — see the migration backfill). No code path ever sets
 * it again: there is no trial state. Selecting a plan always creates a
 * PENDING_APPROVAL subscription; only a SUPER_ADMIN approve action moves it
 * to ACTIVE, and only a SUPER_ADMIN reject action (with a reason) moves it
 * to REJECTED.
 */
export const SUBSCRIPTION_STATUSES = [
  'TRIALING',
  'ACTIVE',
  'PAST_DUE',
  'SUSPENDED',
  'CANCELLED',
  'PENDING_APPROVAL',
  'REJECTED',
] as const;
export type SubscriptionStatus = (typeof SUBSCRIPTION_STATUSES)[number];

/**
 * WHATSAPP_CONNECTION and TEMPLATE_SYNC are retained only for type-fidelity
 * with the Postgres enum (pre-existing rows predating Milestone 2, already
 * backfilled to COMPLETED by that migration — see OnboardingService).
 * WhatsApp connection is not part of onboarding: the real sequence is
 * EMAIL_VERIFICATION -> PLAN_SELECTION -> PENDING_APPROVAL -> COMPLETED.
 */
export const ONBOARDING_STEPS = [
  'ACCOUNT_CREATED',
  'EMAIL_VERIFICATION',
  'COMPANY_CREATED',
  'PLAN_SELECTION',
  'WHATSAPP_CONNECTION',
  'TEMPLATE_SYNC',
  'COMPLETED',
  'PENDING_APPROVAL',
] as const;
export type OnboardingStep = (typeof ONBOARDING_STEPS)[number];

/**
 * Every plan was originally USD; PKR was introduced per-plan (Starter/
 * Professional/Business), not platform-wide — see the pricing-update build
 * report — so a plan's currency travels with its price instead of being
 * assumed by the frontend.
 */
export const CURRENCIES = ['USD', 'PKR'] as const;
export type Currency = (typeof CURRENCIES)[number];

/** No payment gateway in this milestone — prices are display-only figures. */
export interface PlanSummary {
  id: string;
  name: string;
  code: string;
  description: string | null;
  monthlyPrice: string;
  yearlyPrice: string;
  currency: Currency;
  teamMemberLimit: number;
  whatsappNumberLimit: number;
  contactLimit: number;
  monthlyOutboundMessageLimit: number;
  /** Max campaigns total for a workspace — see the Campaigns module build report. */
  campaignLimit: number;
  automationLimit: number;
  maxRecipientsPerCampaign: number;
  monthlyWhatsappCampaignSends: number;
  apiAccessEnabled: boolean;
  /** Whether this plan includes the AI Agent. */
  aiAgentEnabled: boolean;
  /** Public API requests per calendar month (UTC). */
  monthlyApiRequestLimit: number;
  webhooksEnabled: boolean;
  webhookSubscriptionLimit: number;
  isActive: boolean;
  sortOrder: number;
}

export interface WorkspaceSubscriptionSummary {
  planCode: string;
  planName: string;
  status: SubscriptionStatus;
  activatedAt: string | null;
  suspendedAt: string | null;
  cancelledAt: string | null;
  rejectionReason: string | null;
}

/**
 * `currentStep` is always server-derived from real state (see
 * OnboardingService.recomputeStep) — never settable directly by the
 * frontend or any API caller, which is what makes skipping a required step
 * impossible. `bypassed` is true only for reviewer@example.com.
 * `whatsappConnected` is informational only (it no longer drives
 * `currentStep` — see rule 10 of the Milestone 2 spec): the frontend uses
 * it to decide whether to show the dashboard's WhatsApp setup card and the
 * Inbox/Contacts/Templates "connect WhatsApp first" state.
 */
export interface OnboardingStatus {
  currentStep: OnboardingStep;
  completedAt: string | null;
  bypassed: boolean;
  suspended: boolean;
  emailVerified: boolean;
  subscriptionStatus: SubscriptionStatus | null;
  planCode: string | null;
  planName: string | null;
  rejectionReason: string | null;
  whatsappConnected: boolean;
}

export interface AdminMetrics {
  totalUsers: number;
  totalWorkspaces: number;
  usersByPlan: Array<{ planCode: string; planName: string; count: number }>;
  pendingApprovalSubscriptions: number;
  activeSubscriptions: number;
  suspendedSubscriptions: number;
  connectedWhatsappAccounts: number;
}

/**
 * Deliberately minimal — never includes any token, secret, verify token,
 * password, or message content (see the Milestone 1 Super Admin build
 * report). Every field here is a name, status enum, date, or the
 * customer-visible rejection reason.
 */
export interface AdminWorkspaceRow {
  companyId: string;
  organizationId: string;
  workspaceName: string;
  ownerUserId: string;
  ownerName: string | null;
  ownerEmail: string;
  emailVerified: boolean;
  planCode: string | null;
  planName: string | null;
  subscriptionStatus: SubscriptionStatus | null;
  rejectionReason: string | null;
  onboardingStep: OnboardingStep | null;
  whatsappConnectionStatus: string | null;
  createdAt: string;
  lastLoginAt: string | null;
  /** ISO timestamp when a Super Admin archived this workspace; null when active in lists. */
  archivedAt: string | null;
}

export interface AdminWorkspaceListResult {
  workspaces: AdminWorkspaceRow[];
  total: number;
  page: number;
  pageSize: number;
}
