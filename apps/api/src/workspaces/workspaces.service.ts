import { ForbiddenException, Injectable } from '@nestjs/common';
import type { TenantContext, WorkspaceSummary } from '@cloudvision/shared';
import { PrismaService } from '../prisma/prisma.service';
import { isPlatformAdministrator, resolveTenantContext } from '../common/tenant-resolution';

@Injectable()
export class WorkspacesService {
  public constructor(private readonly prisma: PrismaService) {}

  public async listWorkspaces(userId: string): Promise<WorkspaceSummary[]> {
    const platformAdmin = await isPlatformAdministrator(this.prisma, userId);

    if (platformAdmin) {
      const companies = await this.prisma.company.findMany({ include: { organization: true } });
      return companies.map((company) => ({
        organizationId: company.organizationId,
        organizationName: company.organization.name,
        companyId: company.id,
        companyName: company.name,
        role: 'PLATFORM_OWNER' as const,
      }));
    }

    const [orgOwnerMemberships, companyMemberships] = await Promise.all([
      this.prisma.organizationMembership.findMany({
        where: { userId, status: 'ACTIVE', role: 'ORGANIZATION_OWNER' },
        include: { organization: { include: { companies: true } } },
      }),
      this.prisma.companyMembership.findMany({
        where: { userId, status: 'ACTIVE' },
        include: { company: { include: { organization: true } } },
      }),
    ]);

    const byCompanyId = new Map<string, WorkspaceSummary>();

    for (const membership of orgOwnerMemberships) {
      for (const company of membership.organization.companies) {
        byCompanyId.set(company.id, {
          organizationId: membership.organizationId,
          organizationName: membership.organization.name,
          companyId: company.id,
          companyName: company.name,
          role: 'ORGANIZATION_OWNER',
        });
      }
    }

    for (const membership of companyMemberships) {
      if (byCompanyId.has(membership.companyId)) continue;
      byCompanyId.set(membership.companyId, {
        organizationId: membership.organizationId,
        organizationName: membership.company.organization.name,
        companyId: membership.companyId,
        companyName: membership.company.name,
        role: membership.role,
      });
    }

    return Array.from(byCompanyId.values());
  }

  /**
   * The one place client-supplied organizationId/companyId are accepted —
   * and only because they are re-validated here against real membership
   * before ever being persisted onto the session. See
   * docs/AUDIT_AND_BUILD_PLAN.md §6.
   */
  public async selectWorkspace(
    userId: string,
    sessionId: string,
    organizationId: string,
    companyId: string,
  ): Promise<TenantContext> {
    const platformAdmin = await isPlatformAdministrator(this.prisma, userId);
    const tenant = await resolveTenantContext(
      this.prisma,
      userId,
      organizationId,
      companyId,
      platformAdmin,
    );
    if (!tenant) {
      throw new ForbiddenException('You do not have access to that workspace.');
    }

    await this.prisma.$transaction([
      this.prisma.session.update({
        where: { id: sessionId },
        data: { activeOrganizationId: organizationId, activeCompanyId: companyId },
      }),
      this.prisma.workspacePreference.upsert({
        where: { userId },
        update: { organizationId, companyId },
        create: { userId, organizationId, companyId },
      }),
    ]);

    return tenant;
  }
}
