import type { TenantContext } from '@cloudvision/shared';
import type { PrismaService } from '../prisma/prisma.service';

/**
 * Single source of truth for "what role, if any, does this user hold in
 * this exact organization/company tuple". Used by the session guard (to
 * derive the request's tenant context), the workspace-select endpoint (to
 * validate a switch before persisting it), and login (to re-validate a
 * stored workspace preference). Every caller of this function is the only
 * place organizationId/companyId ever come from outside the session — see
 * docs/AUDIT_AND_BUILD_PLAN.md §3.4/§6.
 */
export async function resolveTenantContext(
  prisma: PrismaService,
  userId: string,
  organizationId: string,
  companyId: string,
  isPlatformAdmin: boolean,
): Promise<TenantContext | null> {
  const company = await prisma.company.findFirst({
    where: { id: companyId, organizationId },
    include: { organization: true },
  });
  if (!company) return null;

  if (isPlatformAdmin) {
    return {
      organizationId,
      companyId,
      organizationName: company.organization.name,
      companyName: company.name,
      role: 'PLATFORM_OWNER',
    };
  }

  const orgMembership = await prisma.organizationMembership.findUnique({
    where: { organizationId_userId: { organizationId, userId } },
  });
  if (
    orgMembership &&
    orgMembership.status === 'ACTIVE' &&
    orgMembership.role === 'ORGANIZATION_OWNER'
  ) {
    return {
      organizationId,
      companyId,
      organizationName: company.organization.name,
      companyName: company.name,
      role: 'ORGANIZATION_OWNER',
    };
  }

  const companyMembership = await prisma.companyMembership.findUnique({
    where: { organizationId_companyId_userId: { organizationId, companyId, userId } },
  });
  if (companyMembership && companyMembership.status === 'ACTIVE') {
    return {
      organizationId,
      companyId,
      organizationName: company.organization.name,
      companyName: company.name,
      role: companyMembership.role,
    };
  }

  return null;
}

export async function isPlatformAdministrator(
  prisma: PrismaService,
  userId: string,
): Promise<boolean> {
  const row = await prisma.platformAdministrator.findUnique({ where: { userId } });
  return Boolean(row);
}
