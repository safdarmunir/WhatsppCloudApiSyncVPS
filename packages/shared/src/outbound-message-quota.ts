/**
 * Monthly outbound-message allowance (`Plan.monthlyOutboundMessageLimit`).
 *
 * Enforced server-side by the API's OutboundMessageQuotaService against a
 * durable per-workspace, per-calendar-month reservation counter. Nothing in
 * this file is a limit source of truth — the Plan row is.
 */

/** Stable machine-readable code on every outbound-quota denial. */
export const OUTBOUND_MESSAGE_LIMIT_REACHED = 'outbound_message_limit_reached';

/**
 * Where a workspace stands this month.
 *
 * `limit`/`remaining` are null when the workspace has no subscription row —
 * the platform's long-standing "legacy data is unlimited" convention, shared
 * with contact quota, campaign and team limits.
 *
 * `used` counts sends that were *admitted*, which includes campaign
 * recipients reserved at launch and sends Meta later rejected. It can exceed
 * `limit` after a plan downgrade; `remaining` is floored at 0 and never
 * negative.
 */
export interface OutboundMessageUsage {
  /** The effective ceiling: plan base + any active admin allowance. */
  limit: number | null;
  used: number;
  remaining: number | null;
  /** ISO timestamp of the first instant of next month, UTC — when usage resets. */
  resetAt: string;
  /** The plan's own allowance, before any admin grant. Null when unlimited. */
  planLimit: number | null;
  /** Extra capacity a SUPER_ADMIN granted for this month. 0 when none. */
  additionalAllowance: number;
}

/** Scope of an admin quota grant. */
export const QUOTA_ALLOWANCE_SCOPES = ['CURRENT_MONTH', 'PERSISTENT'] as const;
export type QuotaAllowanceScope = (typeof QUOTA_ALLOWANCE_SCOPES)[number];

/** One admin grant, as the admin screen lists it. Never shown to customers. */
export interface OutboundQuotaAllowanceGrant {
  id: string;
  additionalMessages: number;
  reason: string;
  scope: QuotaAllowanceScope;
  /** `YYYY-MM-DD` for a month-scoped grant, null for a persistent one. */
  periodStart: string | null;
  grantedByName: string | null;
  grantedAt: string;
  revokedAt: string | null;
  revokedByName: string | null;
  revokeReason: string | null;
  active: boolean;
}

/** What the admin quota panel renders for one workspace. */
export interface AdminOutboundQuotaView {
  organizationId: string;
  companyId: string;
  companyName: string;
  planName: string | null;
  usage: OutboundMessageUsage;
  grants: OutboundQuotaAllowanceGrant[];
}

/** Details echoed on a denial, so a client can explain exactly what happened. */
export interface OutboundMessageLimitDetails {
  limit: number;
  used: number;
  remaining: number;
  requested: number;
  resetAt: string;
}

/** The share of the monthly allowance at which the UI starts warning. */
export const OUTBOUND_MESSAGE_WARNING_RATIO = 0.8;

/** First instant of the UTC calendar month containing `now`. */
export function outboundUsagePeriodStart(now: Date = new Date()): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

/** First instant of the following UTC month — when the allowance resets. */
export function outboundUsagePeriodEnd(now: Date = new Date()): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
}
