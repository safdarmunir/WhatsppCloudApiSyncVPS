import type { MembershipRole, MembershipStatus } from './roles';

/** One workspace a team member belongs to — powers the "Workspaces" column in the Team list. Always scoped to the current organization; never another org's companies. */
export interface TeamMemberWorkspace {
  companyId: string;
  companyName: string;
}

/**
 * A team member as shown in the Team list — one row per User who holds a
 * CompanyMembership in the current workspace (ACTIVE or SUSPENDED; suspended
 * rows are included so they can be reactivated from the same list).
 * `role`/`status` reflect this user's membership in the CURRENTLY SELECTED
 * workspace specifically — the same membership GET /team/members has always
 * scoped to. `workspaces` additionally lists every company within this same
 * organization (not just the current one) this user also belongs to.
 */
export interface TeamMemberSummary {
  userId: string;
  email: string;
  displayName: string | null;
  phone: string | null;
  role: MembershipRole;
  status: MembershipStatus;
  joinedAt: string;
  workspaces: TeamMemberWorkspace[];
}

export interface TeamMemberListResult {
  members: TeamMemberSummary[];
}

/**
 * "Total Workspaces" is the total number of companies under the current
 * organization (not a per-member count) — see the Step 7 plan.
 */
export interface TeamStatsSummary {
  totalMembers: number;
  last30DaysMembers: number;
  totalWorkspaces: number;
}
