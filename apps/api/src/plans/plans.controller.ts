import { BadRequestException, Body, Controller, Get, HttpCode, Post, Req, UseGuards } from '@nestjs/common';
import { PERMISSIONS, planSelectSchema, type RequestActor } from '@cloudvision/shared';
import { SessionGuard, type RequestWithActor } from '../common/session.guard';
import { TenantRequiredGuard } from '../common/tenant-required.guard';
import { PermissionGuard } from '../common/permission.guard';
import { RequirePermission } from '../common/permission.decorator';
import { CurrentActor } from '../common/current-actor.decorator';
import { AuditService } from '../audit/audit.service';
import { PlansService } from './plans.service';

@Controller('plans')
export class PlansController {
  public constructor(
    private readonly plansService: PlansService,
    private readonly auditService: AuditService,
  ) {}

  /** Public — powers /pricing and the authenticated plan-selection step alike. */
  @Get()
  public async list() {
    const plans = await this.plansService.listActivePlans();
    return { plans };
  }

  @Post('select')
  @HttpCode(200)
  @UseGuards(SessionGuard, TenantRequiredGuard, PermissionGuard)
  @RequirePermission(PERMISSIONS.BILLING_MANAGE)
  public async select(
    @Body() body: unknown,
    @CurrentActor() actor: RequestActor,
    @Req() req: RequestWithActor,
  ) {
    const parsed = planSelectSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.issues.map((issue) => issue.message).join(' '));
    }
    const tenant = actor.tenant!;

    await this.plansService.selectPlan({
      organizationId: tenant.organizationId,
      companyId: tenant.companyId,
      planCode: parsed.data.planCode,
      changedByUserId: actor.identity.userId,
    });

    await this.auditService.record({
      organizationId: tenant.organizationId,
      companyId: tenant.companyId,
      actorUserId: actor.identity.userId,
      action: 'billing.plan_selected',
      entityType: 'workspace_subscription',
      ipAddress: req.ip,
      metadata: { planCode: parsed.data.planCode, billingCycle: parsed.data.billingCycle },
    });

    return { ok: true };
  }
}
