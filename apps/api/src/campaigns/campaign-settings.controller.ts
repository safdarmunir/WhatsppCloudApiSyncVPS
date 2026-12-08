import { BadRequestException, Body, Controller, Get, Patch, Req, UseGuards } from '@nestjs/common';
import { PERMISSIONS, updateCampaignSettingsSchema, type RequestActor } from '@cloudvision/shared';
import { SessionGuard, type RequestWithActor } from '../common/session.guard';
import { TenantRequiredGuard } from '../common/tenant-required.guard';
import { WorkspaceApprovedGuard } from '../common/workspace-approved.guard';
import { PermissionGuard } from '../common/permission.guard';
import { RequirePermission } from '../common/permission.decorator';
import { CurrentActor } from '../common/current-actor.decorator';
import { RateLimit, RateLimitGuard } from '../common/rate-limit.guard';
import { AuditService } from '../audit/audit.service';
import { CampaignSettingsService } from './campaign-settings.service';

@Controller('campaigns/settings')
@UseGuards(SessionGuard, TenantRequiredGuard, WorkspaceApprovedGuard, PermissionGuard, RateLimitGuard)
export class CampaignSettingsController {
  public constructor(
    private readonly settingsService: CampaignSettingsService,
    private readonly auditService: AuditService,
  ) {}

  @Get()
  @RequirePermission(PERMISSIONS.CAMPAIGNS_MANAGE)
  public async get(@CurrentActor() actor: RequestActor) {
    const tenant = actor.tenant!;
    const settings = await this.settingsService.get(tenant.organizationId, tenant.companyId);
    return { settings };
  }

  @Patch()
  @RequirePermission(PERMISSIONS.CAMPAIGNS_MANAGE)
  @RateLimit({ points: 20, durationSeconds: 60, keyPrefix: 'campaign-settings.update' })
  public async update(
    @Body() body: unknown,
    @CurrentActor() actor: RequestActor,
    @Req() req: RequestWithActor,
  ) {
    const parsed = updateCampaignSettingsSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.issues.map((issue) => issue.message).join(' '));
    }
    const tenant = actor.tenant!;

    const settings = await this.settingsService.update(
      tenant.organizationId,
      tenant.companyId,
      actor.identity.userId,
      parsed.data,
    );

    await this.auditService.record({
      organizationId: tenant.organizationId,
      companyId: tenant.companyId,
      actorUserId: actor.identity.userId,
      action: 'campaign_settings.updated',
      entityType: 'campaign_settings',
      ipAddress: req.ip,
      metadata: {},
    });

    return { settings };
  }
}
