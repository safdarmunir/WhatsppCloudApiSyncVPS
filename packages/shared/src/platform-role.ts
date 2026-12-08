/**
 * Platform-level authorization — entirely separate from workspace
 * (MembershipRole) roles. A SUPER_ADMIN can operate /admin without that
 * ever implying OWNER/ADMIN/AGENT/VIEWER-style access to any tenant's
 * workspace data; the two systems are never consulted together (see
 * PERMISSIONS/hasPermission in permissions.ts, which never reads
 * platformRole, and SuperAdminGuard in the API, which never reads
 * workspace membership).
 */
export const PLATFORM_ROLES = ['USER', 'SUPER_ADMIN'] as const;
export type PlatformRole = (typeof PLATFORM_ROLES)[number];

export function isPlatformRole(value: string): value is PlatformRole {
  return (PLATFORM_ROLES as readonly string[]).includes(value);
}

export function isSuperAdmin(role: PlatformRole | null | undefined): boolean {
  return role === 'SUPER_ADMIN';
}
