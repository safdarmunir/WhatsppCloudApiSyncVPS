import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@cloudvision/database';
import type {
  AdminCampaignListResult,
  AdminCampaignRow,
  AdminCampaignsQuery,
  AdminMetrics,
  AdminWorkspaceListResult,
  AdminWorkspaceRow,
  AdminWorkspacesQuery,
} from '@cloudvision/shared';
import { PrismaService } from '../prisma/prisma.service';
import { OnboardingService } from '../onboarding/onboarding.service';
import { PlansService } from '../plans/plans.service';

export interface WorkspaceRef {
  organizationId: string;
  companyId: string;
}

@Injectable()
export class AdminService {
  public constructor(
    private readonly prisma: PrismaService,
    private readonly onboardingService: OnboardingService,
    private readonly plansService: PlansService,
  ) {}

  public async getMetrics(): Promise<AdminMetrics> {
    const [totalUsers, totalWorkspaces, subscriptionsByStatus, subscriptionsByPlan, connectedWhatsappAccounts] =
      await Promise.all([
        this.prisma.user.count(),
        this.prisma.company.count(),
        this.prisma.workspaceSubscription.groupBy({ by: ['status'], _count: { _all: true } }),
        this.prisma.workspaceSubscription.groupBy({ by: ['planId'], _count: { _all: true } }),
        this.prisma.whatsAppConnection.count({ where: { status: 'CONNECTED' } }),
      ]);

    const plans = await this.prisma.plan.findMany({
      where: { id: { in: subscriptionsByPlan.map((row) => row.planId) } },
    });
    const planById = new Map(plans.map((plan) => [plan.id, plan]));

    const statusCount = (status: string) =>
      subscriptionsByStatus.find((row) => row.status === status)?._count._all ?? 0;

    return {
      totalUsers,
      totalWorkspaces,
      usersByPlan: subscriptionsByPlan.map((row) => ({
        planCode: planById.get(row.planId)?.code ?? 'unknown',
        planName: planById.get(row.planId)?.name ?? 'Unknown',
        count: row._count._all,
      })),
      pendingApprovalSubscriptions: statusCount('PENDING_APPROVAL'),
      activeSubscriptions: statusCount('ACTIVE'),
      suspendedSubscriptions: statusCount('SUSPENDED'),
      connectedWhatsappAccounts,
    };
  }

  /**
   * Deliberately minimal projection — see AdminWorkspaceRow: no token, no
   * secret, no verify token, no password, no message content ever appears
   * here. `status` filters to a single subscription status (e.g.
   * PENDING_APPROVAL) — what powers the Super Admin's "pending applications"
   * view.
   *
   * IMPORTANT: this query starts from `company.findMany` and reaches every
   * other table (`createdBy`, `subscription`, `onboardingProgress`,
   * `whatsappConnection`) only through Prisma `include`, never `where`-side
   * relation filters that would require a match. Every one of those four
   * relations is optional in schema.prisma (`?`), so Prisma compiles each
   * `include` to a LEFT JOIN — a company with no subscription yet, no
   * WhatsApp connection, and no messages still comes back as a row with
   * those fields simply `null`. A brand-new PENDING_APPROVAL application
   * must never be excluded by this query; see
   * apps/api/test/admin-approval.test.ts for the regression coverage.
   */
  public async listWorkspaces(query: AdminWorkspacesQuery): Promise<AdminWorkspaceListResult> {
    const { search, status, page, pageSize } = query;
    const trimmed = search?.trim();

    const where: Prisma.CompanyWhereInput = {
      ...(trimmed
        ? {
            OR: [
              { name: { contains: trimmed, mode: 'insensitive' } },
              { createdBy: { email: { contains: trimmed, mode: 'insensitive' } } },
              { createdBy: { displayName: { contains: trimmed, mode: 'insensitive' } } },
            ],
          }
        : {}),
      ...(status ? { subscription: { status } } : {}),
      archivedAt: query.archived === 'only' ? { not: null } : null,
    };

    const [rows, total] = await Promise.all([
      this.prisma.company.findMany({
        where,
        include: {
          createdBy: true,
          subscription: { include: { plan: true } },
          onboardingProgress: true,
          whatsappConnection: true,
        },
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      this.prisma.company.count({ where }),
    ]);

    const ownerIds = rows.map((row) => row.createdById).filter((id): id is string => Boolean(id));
    const lastSessions = ownerIds.length
      ? await this.prisma.session.groupBy({
          by: ['userId'],
          where: { userId: { in: ownerIds } },
          _max: { lastUsedAt: true },
        })
      : [];
    const lastLoginByUser = new Map(lastSessions.map((row) => [row.userId, row._max.lastUsedAt]));

    const workspaces: AdminWorkspaceRow[] = rows.map((row) => ({
      companyId: row.id,
      organizationId: row.organizationId,
      workspaceName: row.name,
      ownerUserId: row.createdById ?? '',
      ownerName: row.createdBy?.displayName ?? null,
      ownerEmail: row.createdBy?.email ?? '',
      emailVerified: Boolean(row.createdBy?.emailVerifiedAt),
      planCode: row.subscription?.plan.code ?? null,
      planName: row.subscription?.plan.name ?? null,
      subscriptionStatus: row.subscription?.status ?? null,
      rejectionReason: row.subscription?.rejectionReason ?? null,
      onboardingStep: row.onboardingProgress?.currentStep ?? null,
      whatsappConnectionStatus: row.whatsappConnection?.status ?? null,
      createdAt: row.createdAt.toISOString(),
      lastLoginAt: row.createdById ? (lastLoginByUser.get(row.createdById)?.toISOString() ?? null) : null,
      archivedAt: row.archivedAt?.toISOString() ?? null,
    }));

    return { workspaces, total, page, pageSize };
  }

  /**
   * Powers the Super Admin's "Pending Applications" section — a fixed,
   * always-visible slice that the dashboard fetches independently of
   * whatever search/filter state the general workspaces table is in, so a
   * new application is never missed just because the table happens to be
   * scrolled, paginated, or filtered elsewhere. Deliberately its own query
   * (not a delegation to listWorkspaces, whose `status` filter is a single
   * value for the general table's dropdown) because "still needs a
   * decision" spans two statuses: PENDING_APPROVAL (never decided) and
   * REJECTED (decided once, but still re-approvable — see
   * AdminService.approveWorkspace, which accepts both).
   */
  public async listPendingApplications(): Promise<AdminWorkspaceRow[]> {
    const rows = await this.prisma.company.findMany({
      where: { archivedAt: null, subscription: { status: { in: ['PENDING_APPROVAL', 'REJECTED'] } } },
      include: {
        createdBy: true,
        subscription: { include: { plan: true } },
        onboardingProgress: true,
        whatsappConnection: true,
      },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });

    return rows.map((row) => ({
      companyId: row.id,
      organizationId: row.organizationId,
      workspaceName: row.name,
      ownerUserId: row.createdById ?? '',
      ownerName: row.createdBy?.displayName ?? null,
      ownerEmail: row.createdBy?.email ?? '',
      emailVerified: Boolean(row.createdBy?.emailVerifiedAt),
      planCode: row.subscription?.plan.code ?? null,
      planName: row.subscription?.plan.name ?? null,
      subscriptionStatus: row.subscription?.status ?? null,
      rejectionReason: row.subscription?.rejectionReason ?? null,
      onboardingStep: row.onboardingProgress?.currentStep ?? null,
      whatsappConnectionStatus: row.whatsappConnection?.status ?? null,
      createdAt: row.createdAt.toISOString(),
      lastLoginAt: null,
      archivedAt: null,
    }));
  }

  /**
   * Deliberately minimal — see AdminCampaignRow: id/channel/status/counts
   * and the workspace name only, never template variable values, email
   * content, or recipient destinations (see SuperAdminGuard's "never gains
   * workspace message access" invariant, the same convention
   * listWorkspaces/listPendingApplications already follow).
   */
  public async listCampaigns(query: AdminCampaignsQuery): Promise<AdminCampaignListResult> {
    const { page, pageSize } = query;

    const [rows, total] = await Promise.all([
      this.prisma.campaign.findMany({
        include: { company: { select: { name: true } } },
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      this.prisma.campaign.count(),
    ]);

    const campaignIds = rows.map((row) => row.id);
    const statusCounts = campaignIds.length
      ? await this.prisma.campaignRecipient.groupBy({
          by: ['campaignId', 'status'],
          where: { campaignId: { in: campaignIds } },
          _count: { _all: true },
        })
      : [];

    const campaigns: AdminCampaignRow[] = rows.map((row) => {
      const sentCount = statusCounts
        .filter((entry) => entry.campaignId === row.id && ['SENT', 'DELIVERED', 'READ', 'OPENED', 'CLICKED'].includes(entry.status))
        .reduce((sum, entry) => sum + entry._count._all, 0);
      const failedCount = statusCounts
        .filter((entry) => entry.campaignId === row.id && entry.status === 'FAILED')
        .reduce((sum, entry) => sum + entry._count._all, 0);

      return {
        id: row.id,
        workspaceName: row.company.name,
        channel: row.channel,
        status: row.status,
        totalRecipients: row.totalRecipients,
        sentCount,
        failedCount,
        createdAt: row.createdAt.toISOString(),
      };
    });

    return { campaigns, total, page, pageSize };
  }

  /**
   * Returns every workspace this user owns (almost always exactly one, per
   * the atomic signup flow) so the controller can record one audit event
   * per workspace touched.
   */
  public async verifyUserEmail(userId: string): Promise<WorkspaceRef[]> {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) {
      throw new NotFoundException('User not found.');
    }
    await this.prisma.user.update({ where: { id: userId }, data: { emailVerifiedAt: new Date() } });

    const companies = await this.prisma.company.findMany({ where: { createdById: userId } });
    await Promise.all(companies.map((c) => this.onboardingService.recomputeStep(c.organizationId, c.id)));
    return companies.map((c) => ({ organizationId: c.organizationId, companyId: c.id }));
  }

  /**
   * Approves a pending (or previously rejected) application: the
   * subscription becomes ACTIVE and onboarding becomes COMPLETED, granting
   * dashboard access. This is the only path from PENDING_APPROVAL/REJECTED
   * to ACTIVE in the whole system — there is no self-service or automatic
   * equivalent (see rule 9 of the Milestone 2 spec).
   *
   * Also atomically verifies the owner's email if it is still unset — under
   * EMAIL_VERIFICATION_MODE=manual (see onboarding.service.ts computeStep),
   * a customer can reach PENDING_APPROVAL without ever having verified, so
   * approval itself is the backstop that guarantees a workspace can never
   * reach COMPLETED with an unverified owner. A SUPER_ADMIN can still verify
   * separately first (see verifyUserEmail) — this is just idempotent insurance,
   * never overwriting an already-set timestamp.
   */
  public async approveWorkspace(companyId: string, approvedByUserId: string): Promise<WorkspaceRef> {
    const company = await this.requireCompany(companyId);
    const subscription = await this.requireSubscription(company.organizationId, companyId);
    if (subscription.status !== 'PENDING_APPROVAL' && subscription.status !== 'REJECTED') {
      throw new ConflictException(
        `This workspace is not awaiting approval (current status: ${subscription.status}).`,
      );
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.workspaceSubscription.update({
        where: { id: subscription.id },
        data: {
          status: 'ACTIVE',
          activatedAt: new Date(),
          approvedByUserId,
          rejectionReason: null,
          rejectedAt: null,
        },
      });
      if (company.createdById) {
        await tx.user.updateMany({
          where: { id: company.createdById, emailVerifiedAt: null },
          data: { emailVerifiedAt: new Date() },
        });
      }
    });

    await this.onboardingService.recomputeStep(company.organizationId, companyId);
    return { organizationId: company.organizationId, companyId };
  }

  /**
   * Rejects a pending application with a customer-visible reason. Only a
   * still-pending application can be rejected — an already-ACTIVE workspace
   * is suspended instead (see suspendWorkspace), never "rejected".
   */
  public async rejectWorkspace(companyId: string, reason: string): Promise<WorkspaceRef> {
    const company = await this.requireCompany(companyId);
    const subscription = await this.requireSubscription(company.organizationId, companyId);
    if (subscription.status !== 'PENDING_APPROVAL') {
      throw new ConflictException(
        `Only a pending application can be rejected (current status: ${subscription.status}).`,
      );
    }
    await this.prisma.workspaceSubscription.update({
      where: { id: subscription.id },
      data: { status: 'REJECTED', rejectionReason: reason, rejectedAt: new Date() },
    });
    await this.onboardingService.recomputeStep(company.organizationId, companyId);
    return { organizationId: company.organizationId, companyId };
  }

  public async suspendWorkspace(companyId: string): Promise<WorkspaceRef> {
    const company = await this.requireCompany(companyId);
    const subscription = await this.requireSubscription(company.organizationId, companyId);
    await this.prisma.workspaceSubscription.update({
      where: { id: subscription.id },
      data: { status: 'SUSPENDED', suspendedAt: new Date() },
    });
    return { organizationId: company.organizationId, companyId };
  }

  public async reactivateWorkspace(companyId: string): Promise<WorkspaceRef> {
    const company = await this.requireCompany(companyId);
    const subscription = await this.requireSubscription(company.organizationId, companyId);
    await this.prisma.workspaceSubscription.update({
      where: { id: subscription.id },
      data: { status: 'ACTIVE', suspendedAt: null, activatedAt: subscription.activatedAt ?? new Date() },
    });
    return { organizationId: company.organizationId, companyId };
  }

  public async changePlan(companyId: string, planCode: string, changedByUserId: string): Promise<WorkspaceRef> {
    const company = await this.requireCompany(companyId);
    const plan = await this.plansService.requirePlanByCode(planCode);
    const subscription = await this.prisma.workspaceSubscription.findUnique({
      where: { organizationId_companyId: { organizationId: company.organizationId, companyId } },
    });

    if (!subscription) {
      await this.plansService.selectPlan({
        organizationId: company.organizationId,
        companyId,
        planCode,
        changedByUserId,
      });
      return { organizationId: company.organizationId, companyId };
    }

    await this.prisma.workspaceSubscription.update({
      where: { id: subscription.id },
      data: { planId: plan.id, changedByUserId },
    });
    return { organizationId: company.organizationId, companyId };
  }

  /**
   * Hides an inactive workspace from the admin lists. Refused while the
   * workspace has a live subscription (ACTIVE / TRIALING / PAST_DUE) — suspend
   * or cancel it first. Reversible via restoreWorkspace; deletes nothing.
   */
  public async archiveWorkspace(companyId: string): Promise<WorkspaceRef> {
    const company = await this.requireCompany(companyId);
    const subscription = await this.prisma.workspaceSubscription.findUnique({
      where: { organizationId_companyId: { organizationId: company.organizationId, companyId } },
    });
    if (subscription && ['ACTIVE', 'TRIALING', 'PAST_DUE'].includes(subscription.status)) {
      throw new ConflictException(
        'This workspace has a live subscription. Suspend or cancel it before archiving.',
      );
    }
    if (!company.archivedAt) {
      await this.prisma.company.update({ where: { id: companyId }, data: { archivedAt: new Date() } });
    }
    return { organizationId: company.organizationId, companyId };
  }

  public async restoreWorkspace(companyId: string): Promise<WorkspaceRef> {
    const company = await this.requireCompany(companyId);
    if (company.archivedAt) {
      await this.prisma.company.update({ where: { id: companyId }, data: { archivedAt: null } });
    }
    return { organizationId: company.organizationId, companyId };
  }

  private async requireCompany(companyId: string) {
    const company = await this.prisma.company.findUnique({ where: { id: companyId } });
    if (!company) {
      throw new NotFoundException('Workspace not found.');
    }
    return company;
  }

  private async requireSubscription(organizationId: string, companyId: string) {
    const subscription = await this.prisma.workspaceSubscription.findUnique({
      where: { organizationId_companyId: { organizationId, companyId } },
    });
    if (!subscription) {
      throw new ConflictException('This workspace has no subscription yet.');
    }
    return subscription;
  }
}
