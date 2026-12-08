import type { MembershipRole } from './roles';
import type { PlatformRole } from './platform-role';

/** Identity established purely from a verified session — never from client-supplied input. */
export interface AuthenticatedIdentity {
  userId: string;
  sessionId: string;
  email: string;
  displayName: string | null;
  isPlatformAdministrator: boolean;
  /** USER | SUPER_ADMIN — never consulted for workspace-level authorization (see PERMISSIONS/hasPermission). */
  platformRole: PlatformRole;
  /** True only for reviewer@example.com — never redirected into onboarding regardless of workspace state. */
  reviewerBypass: boolean;
}

/**
 * The tenant the current request is acting within. This is derived
 * server-side from the session's stored active workspace selection (set only
 * by the workspace-select endpoint, which itself re-validates membership) —
 * never trusted from a request body, query string, or header. See
 * docs/AUDIT_AND_BUILD_PLAN.md §3.4/§6 and MILESTONE_1_FOUNDATION.md.
 */
export interface TenantContext {
  organizationId: string;
  companyId: string;
  organizationName: string;
  companyName: string;
  role: MembershipRole;
}

export interface RequestActor {
  identity: AuthenticatedIdentity;
  tenant: TenantContext | null;
}

export interface WorkspaceSummary {
  organizationId: string;
  organizationName: string;
  companyId: string;
  companyName: string;
  role: MembershipRole;
}
