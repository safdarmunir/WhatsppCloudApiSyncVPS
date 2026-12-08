import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import type { Plan } from '@cloudvision/database';
import type { PlanSummary } from '@cloudvision/shared';
import { PrismaService } from '../prisma/prisma.service';
import { OnboardingService } from '../onboarding/onboarding.service';

export interface SelectPlanParams {
  organizationId: string;
  companyId: string;
  planCode: string;
  changedByUserId: string;
}

@Injectable()
export class PlansService {
  public constructor(
    private readonly prisma: PrismaService,
    private readonly onboardingService: OnboardingService,
  ) {}

  /** Public — /pricing and the authenticated plan-selection step share this list. */
  public async listActivePlans(): Promise<PlanSummary[]> {
    const rows = await this.prisma.plan.findMany({
      where: { isActive: true },
      orderBy: { sortOrder: 'asc' },
    });
    return rows.map((row) => this.toSummary(row));
  }

  /**
   * Self-service plan selection — always starts (or resubmits) a
   * PENDING_APPROVAL subscription. There is no trial state and no
   * self-service path to ACTIVE: only a SUPER_ADMIN approve action can do
   * that (see AdminService.approveWorkspace). Re-selecting while still
   * PENDING_APPROVAL or after a REJECTED decision resets to
   * PENDING_APPROVAL (a fresh application); once a workspace has been
   * approved (or suspended/cancelled), plan changes are admin-only.
   */
  public async selectPlan(params: SelectPlanParams): Promise<void> {
    const { organizationId, companyId, planCode, changedByUserId } = params;

    const plan = await this.prisma.plan.findUnique({ where: { code: planCode } });
    if (!plan || !plan.isActive) {
      throw new NotFoundException('Unknown or inactive plan.');
    }

    const existing = await this.prisma.workspaceSubscription.findUnique({
      where: { organizationId_companyId: { organizationId, companyId } },
    });
    if (existing && existing.status !== 'PENDING_APPROVAL' && existing.status !== 'REJECTED') {
      throw new ConflictException(
        'This workspace already has a decided subscription — plan changes are made by a Super Admin from here on.',
      );
    }

    await this.prisma.workspaceSubscription.upsert({
      where: { organizationId_companyId: { organizationId, companyId } },
      update: {
        planId: plan.id,
        status: 'PENDING_APPROVAL',
        rejectionReason: null,
        rejectedAt: null,
        changedByUserId,
      },
      create: {
        organizationId,
        companyId,
        planId: plan.id,
        status: 'PENDING_APPROVAL',
        changedByUserId,
      },
    });

    await this.onboardingService.recomputeStep(organizationId, companyId);
  }

  public async requirePlanByCode(code: string): Promise<Plan> {
    const plan = await this.prisma.plan.findUnique({ where: { code } });
    if (!plan) {
      throw new ConflictException(`Unknown plan code "${code}".`);
    }
    return plan;
  }

  private toSummary(row: Plan): PlanSummary {
    return {
      id: row.id,
      name: row.name,
      code: row.code,
      description: row.description,
      monthlyPrice: row.monthlyPrice.toString(),
      yearlyPrice: row.yearlyPrice.toString(),
      currency: row.currency,
      teamMemberLimit: row.teamMemberLimit,
      whatsappNumberLimit: row.whatsappNumberLimit,
      contactLimit: row.contactLimit,
      monthlyOutboundMessageLimit: row.monthlyOutboundMessageLimit,
      campaignLimit: row.campaignLimit,
      automationLimit: row.automationLimit,
      maxRecipientsPerCampaign: row.maxRecipientsPerCampaign,
      monthlyWhatsappCampaignSends: row.monthlyWhatsappCampaignSends,
      apiAccessEnabled: row.apiAccessEnabled,
      aiAgentEnabled: row.aiAgentEnabled,
      monthlyApiRequestLimit: row.monthlyApiRequestLimit,
      webhooksEnabled: row.webhooksEnabled,
      webhookSubscriptionLimit: row.webhookSubscriptionLimit,
      isActive: row.isActive,
      sortOrder: row.sortOrder,
    };
  }
}
