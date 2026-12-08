import { ForbiddenException } from '@nestjs/common';
import type { Plan, Prisma, SubscriptionStatus, WorkspaceSubscription } from '@cloudvision/database';

/**
 * Plan entitlements for integration features (public API, outbound webhooks).
 *
 * Unlike the older numeric limits (team members, campaigns), which treat a
 * workspace with no subscription row as unlimited legacy data, these features
 * are DEFAULT-DENY. A feature is available only when:
 *
 *   1. the workspace has a subscription in good standing, and
 *   2. that subscription's plan enables the feature.
 *
 * Capabilities come from Plan columns, never from a plan's name or code.
 */

/**
 * Subscription states in which paid features work. PAST_DUE is a payment
 * grace state, not a suspension. PENDING_APPROVAL, REJECTED, SUSPENDED and
 * CANCELLED — and no subscription at all — deny.
 */
export const ENTITLED_SUBSCRIPTION_STATUSES: readonly SubscriptionStatus[] = ['ACTIVE', 'TRIALING', 'PAST_DUE'];

/**
 * The same rule, for callers holding a bare status string (the billing
 * overview the web shell gates on). Keeping it next to the constant is what
 * stops the API and the frontend drifting apart on what "entitled" means.
 */
export function isEntitledSubscriptionStatus(status: string | null | undefined): boolean {
  return !!status && (ENTITLED_SUBSCRIPTION_STATUSES as readonly string[]).includes(status);
}

export interface WorkspaceEntitlements {
  subscriptionStatus: SubscriptionStatus | null;
  planCode: string | null;
  planName: string | null;
  inGoodStanding: boolean;
  api: { enabled: boolean; monthlyRequestLimit: number };
  webhooks: { enabled: boolean; subscriptionLimit: number };
  /** Flow Builder. `activeLimit` is the most ACTIVE automations at once. */
  automations: { enabled: boolean; activeLimit: number };
  /** AI Agent (knowledge base, auto-reply, handover). */
  ai: { enabled: boolean };
}

export type EntitlementDenial =
  | 'workspace_not_active'
  | 'api_access_not_in_plan'
  | 'webhooks_not_in_plan'
  | 'automations_not_in_plan'
  | 'ai_agent_not_in_plan';

export function entitlementsFromSubscription(
  subscription: (WorkspaceSubscription & { plan: Plan }) | null | undefined,
): WorkspaceEntitlements {
  const inGoodStanding = !!subscription && ENTITLED_SUBSCRIPTION_STATUSES.includes(subscription.status);
  const plan = subscription?.plan;
  return {
    subscriptionStatus: subscription?.status ?? null,
    planCode: plan?.code ?? null,
    planName: plan?.name ?? null,
    inGoodStanding,
    api: {
      enabled: inGoodStanding && !!plan?.apiAccessEnabled && (plan?.monthlyApiRequestLimit ?? 0) > 0,
      monthlyRequestLimit: inGoodStanding ? (plan?.monthlyApiRequestLimit ?? 0) : 0,
    },
    webhooks: {
      enabled: inGoodStanding && !!plan?.webhooksEnabled && (plan?.webhookSubscriptionLimit ?? 0) > 0,
      subscriptionLimit: inGoodStanding ? (plan?.webhookSubscriptionLimit ?? 0) : 0,
    },
    // Plan.automationLimit is the existing column (0 on Starter, 5 on
    // Professional, …) — no second limit field is introduced. A plan with a
    // limit of 0 may still hold drafts; it simply cannot activate any.
    automations: {
      enabled: inGoodStanding && (plan?.automationLimit ?? 0) > 0,
      activeLimit: inGoodStanding ? (plan?.automationLimit ?? 0) : 0,
    },
    ai: { enabled: inGoodStanding && !!plan?.aiAgentEnabled },
  };
}

type SubscriptionReader = Pick<Prisma.TransactionClient, 'workspaceSubscription'>;

export async function loadWorkspaceEntitlements(
  db: SubscriptionReader,
  organizationId: string,
  companyId: string,
): Promise<WorkspaceEntitlements> {
  const subscription = await db.workspaceSubscription.findUnique({
    where: { organizationId_companyId: { organizationId, companyId } },
    include: { plan: true },
  });
  return entitlementsFromSubscription(subscription);
}

export function apiDenial(entitlements: WorkspaceEntitlements): EntitlementDenial | null {
  if (!entitlements.inGoodStanding) return 'workspace_not_active';
  return entitlements.api.enabled ? null : 'api_access_not_in_plan';
}

export function webhooksDenial(entitlements: WorkspaceEntitlements): EntitlementDenial | null {
  if (!entitlements.inGoodStanding) return 'workspace_not_active';
  return entitlements.webhooks.enabled ? null : 'webhooks_not_in_plan';
}

/**
 * Denies only when the workspace itself is not in good standing. A plan
 * whose automationLimit is 0 is *entitled* to the feature (drafts, run
 * history) — activation is refused separately by the limit check, which
 * reports limit/used/remaining rather than a flat "not in your plan".
 */
export function automationsDenial(entitlements: WorkspaceEntitlements): EntitlementDenial | null {
  return entitlements.inGoodStanding ? null : 'workspace_not_active';
}

/** Default-deny, exactly like the public API and outbound webhooks. */
export function aiDenial(entitlements: WorkspaceEntitlements): EntitlementDenial | null {
  if (!entitlements.inGoodStanding) return 'workspace_not_active';
  return entitlements.ai.enabled ? null : 'ai_agent_not_in_plan';
}

export const ENTITLEMENT_DENIAL_MESSAGES: Record<EntitlementDenial, string> = {
  workspace_not_active: 'This workspace does not have an active subscription.',
  api_access_not_in_plan: 'API access is not included in this workspace’s current plan.',
  webhooks_not_in_plan: 'Webhooks are not included in this workspace’s current plan.',
  automations_not_in_plan: 'Automations are not included in this workspace’s current plan.',
  ai_agent_not_in_plan: 'The AI Agent is not included in this workspace’s current plan.',
};

/** 403 with a stable machine-readable code, for session-authenticated management routes. */
export function entitlementForbidden(denial: EntitlementDenial): ForbiddenException {
  return new ForbiddenException({ statusCode: 403, code: denial, message: ENTITLEMENT_DENIAL_MESSAGES[denial] });
}
