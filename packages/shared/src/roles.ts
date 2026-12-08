/**
 * Canonical membership role list. Must stay byte-for-byte identical to the
 * `MembershipRole` enum in packages/database/prisma/schema.prisma — both
 * describe the same set of values, one for the database, one for app code
 * that must not import the Prisma client (e.g. the web app).
 */
export const MEMBERSHIP_ROLES = [
  'PLATFORM_OWNER',
  'ORGANIZATION_OWNER',
  'COMPANY_ADMIN',
  'MANAGER',
  'AGENT',
  'VIEWER',
] as const;

export type MembershipRole = (typeof MEMBERSHIP_ROLES)[number];

/** Higher rank = more privileged. Used for "at least this role" checks. */
export const ROLE_RANK: Record<MembershipRole, number> = {
  PLATFORM_OWNER: 100,
  ORGANIZATION_OWNER: 80,
  COMPANY_ADMIN: 60,
  MANAGER: 40,
  AGENT: 20,
  VIEWER: 0,
};

export function isMembershipRole(value: string): value is MembershipRole {
  return (MEMBERSHIP_ROLES as readonly string[]).includes(value);
}

export function roleRank(role: MembershipRole): number {
  return ROLE_RANK[role];
}

export function roleAtLeast(
  role: MembershipRole | null | undefined,
  minimum: MembershipRole,
): boolean {
  if (!role) return false;
  return ROLE_RANK[role] >= ROLE_RANK[minimum];
}

export function highestRole(
  roles: Array<MembershipRole | null | undefined>,
): MembershipRole | null {
  let best: MembershipRole | null = null;
  for (const role of roles) {
    if (!role) continue;
    if (!best || ROLE_RANK[role] > ROLE_RANK[best]) {
      best = role;
    }
  }
  return best;
}

/**
 * Canonical membership status list. Must stay byte-for-byte identical to
 * the `MembershipStatus` enum in packages/database/prisma/schema.prisma —
 * same reasoning as MEMBERSHIP_ROLES above.
 */
export const MEMBERSHIP_STATUSES = ['ACTIVE', 'SUSPENDED'] as const;
export type MembershipStatus = (typeof MEMBERSHIP_STATUSES)[number];
