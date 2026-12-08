import { BadRequestException, Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import {
  createWhatsAppCampaignSchema,
  listCampaignRecipientsQuerySchema,
  listCampaignsQuerySchema,
  PERMISSIONS,
  updateCampaignSchema,
  type RequestActor,
} from '@cloudvision/shared';
import { SessionGuard, type RequestWithActor } from '../common/session.guard';
import { TenantRequiredGuard } from '../common/tenant-required.guard';
import { WorkspaceApprovedGuard } from '../common/workspace-approved.guard';
import { PermissionGuard } from '../common/permission.guard';
import { RequirePermission } from '../common/permission.decorator';
import { CurrentActor } from '../common/current-actor.decorator';
import { RateLimit, RateLimitGuard } from '../common/rate-limit.guard';
import type { CampaignDetail } from '@cloudvision/shared';
import { AuditService } from '../audit/audit.service';
import { CampaignsService } from './campaigns.service';
import { CampaignDispatchDeferredException } from './campaign-tick-scheduler.service';

/**
 * Resolves a dispatch-starting action to the saved campaign either way, so
 * the caller can audit the state change before surfacing a deferred dispatch
 * as the 503 it is.
 */
async function settleDispatch(
  action: Promise<CampaignDetail>,
): Promise<{ campaign: CampaignDetail; deferred: CampaignDispatchDeferredException | null }> {
  try {
    return { campaign: await action, deferred: null };
  } catch (error) {
    if (error instanceof CampaignDispatchDeferredException) {
      return { campaign: error.campaign, deferred: error };
    }
    throw error;
  }
}

@Controller('campaigns')
@UseGuards(SessionGuard, TenantRequiredGuard, WorkspaceApprovedGuard, PermissionGuard, RateLimitGuard)
export class CampaignsController {
  public constructor(
    private readonly campaignsService: CampaignsService,
    private readonly auditService: AuditService,
  ) {}

  @Get()
  @RequirePermission(PERMISSIONS.CAMPAIGNS_VIEW)
  public async list(@Query() query: unknown, @CurrentActor() actor: RequestActor) {
    const parsed = listCampaignsQuerySchema.safeParse(query);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.issues.map((issue) => issue.message).join(' '));
    }
    const tenant = actor.tenant!;
    return this.campaignsService.list(tenant.organizationId, tenant.companyId, parsed.data);
  }

  @Post('whatsapp')
  @HttpCode(201)
  @RequirePermission(PERMISSIONS.CAMPAIGNS_MANAGE)
  @RateLimit({ points: 20, durationSeconds: 60, keyPrefix: 'campaigns.create' })
  public async createWhatsApp(
    @Body() body: unknown,
    @CurrentActor() actor: RequestActor,
    @Req() req: RequestWithActor,
  ) {
    const parsed = createWhatsAppCampaignSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.issues.map((issue) => issue.message).join(' '));
    }
    const tenant = actor.tenant!;
    const campaign = await this.campaignsService.createDraft(
      tenant.organizationId,
      tenant.companyId,
      actor.identity.userId,
      parsed.data,
    );
    await this.recordCreated(tenant, actor, req, campaign.id, campaign.name);
    return { campaign };
  }

  @Get(':id')
  @RequirePermission(PERMISSIONS.CAMPAIGNS_VIEW)
  public async get(@Param('id') id: string, @CurrentActor() actor: RequestActor) {
    const tenant = actor.tenant!;
    const campaign = await this.campaignsService.get(tenant.organizationId, tenant.companyId, id);
    return { campaign };
  }

  @Patch(':id')
  @RequirePermission(PERMISSIONS.CAMPAIGNS_MANAGE)
  @RateLimit({ points: 60, durationSeconds: 60, keyPrefix: 'campaigns.update' })
  public async update(@Param('id') id: string, @Body() body: unknown, @CurrentActor() actor: RequestActor) {
    const parsed = updateCampaignSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.issues.map((issue) => issue.message).join(' '));
    }
    const tenant = actor.tenant!;
    const campaign = await this.campaignsService.updateDraft(tenant.organizationId, tenant.companyId, id, parsed.data);
    return { campaign };
  }

  @Post(':id/audience-preview')
  @HttpCode(200)
  @RequirePermission(PERMISSIONS.CAMPAIGNS_MANAGE)
  @RateLimit({ points: 30, durationSeconds: 60, keyPrefix: 'campaigns.audience-preview' })
  public async audiencePreview(@Param('id') id: string, @CurrentActor() actor: RequestActor) {
    const tenant = actor.tenant!;
    const preview = await this.campaignsService.getAudiencePreview(tenant.organizationId, tenant.companyId, id);
    return { preview };
  }

  @Post(':id/test')
  @HttpCode(200)
  @RequirePermission(PERMISSIONS.CAMPAIGNS_MANAGE)
  @RateLimit({ points: 5, durationSeconds: 60, keyPrefix: 'campaigns.test' })
  public async sendTest(@Param('id') id: string, @CurrentActor() actor: RequestActor, @Req() req: RequestWithActor) {
    const tenant = actor.tenant!;
    await this.campaignsService.sendTest(tenant.organizationId, tenant.companyId, id);
    await this.auditService.record({
      organizationId: tenant.organizationId,
      companyId: tenant.companyId,
      actorUserId: actor.identity.userId,
      action: 'campaigns.test_sent',
      entityType: 'campaign',
      entityId: id,
      ipAddress: req.ip,
      metadata: {},
    });
    return { ok: true };
  }

  @Post(':id/send')
  @HttpCode(200)
  @RequirePermission(PERMISSIONS.CAMPAIGNS_MANAGE)
  @RateLimit({ points: 10, durationSeconds: 60, keyPrefix: 'campaigns.send' })
  public async send(@Param('id') id: string, @CurrentActor() actor: RequestActor, @Req() req: RequestWithActor) {
    const tenant = actor.tenant!;
    // A deferred dispatch still changed the campaign (it is SCHEDULED/QUEUED
    // and will start), so it is audited before the 503 is returned.
    const { campaign, deferred } = await settleDispatch(
      this.campaignsService.scheduleOrSend(tenant.organizationId, tenant.companyId, id),
    );
    await this.auditService.record({
      organizationId: tenant.organizationId,
      companyId: tenant.companyId,
      actorUserId: actor.identity.userId,
      action: campaign.status === 'SCHEDULED' ? 'campaigns.scheduled' : 'campaigns.sent',
      entityType: 'campaign',
      entityId: campaign.id,
      ipAddress: req.ip,
      metadata: {
        status: campaign.status,
        eligibleRecipients: campaign.eligibleRecipients,
        ...(deferred ? { dispatchDeferred: true } : {}),
      },
    });
    if (deferred) throw deferred;
    return { campaign };
  }

  @Post(':id/pause')
  @HttpCode(200)
  @RequirePermission(PERMISSIONS.CAMPAIGNS_MANAGE)
  @RateLimit({ points: 20, durationSeconds: 60, keyPrefix: 'campaigns.lifecycle' })
  public async pause(@Param('id') id: string, @CurrentActor() actor: RequestActor) {
    const tenant = actor.tenant!;
    const campaign = await this.campaignsService.pause(tenant.organizationId, tenant.companyId, id);
    return { campaign };
  }

  @Post(':id/resume')
  @HttpCode(200)
  @RequirePermission(PERMISSIONS.CAMPAIGNS_MANAGE)
  @RateLimit({ points: 20, durationSeconds: 60, keyPrefix: 'campaigns.lifecycle' })
  public async resume(@Param('id') id: string, @CurrentActor() actor: RequestActor) {
    const tenant = actor.tenant!;
    const campaign = await this.campaignsService.resume(tenant.organizationId, tenant.companyId, id);
    return { campaign };
  }

  @Post(':id/unschedule')
  @HttpCode(200)
  @RequirePermission(PERMISSIONS.CAMPAIGNS_MANAGE)
  @RateLimit({ points: 20, durationSeconds: 60, keyPrefix: 'campaigns.lifecycle' })
  public async unschedule(@Param('id') id: string, @CurrentActor() actor: RequestActor, @Req() req: RequestWithActor) {
    const tenant = actor.tenant!;
    const campaign = await this.campaignsService.unschedule(tenant.organizationId, tenant.companyId, id);
    await this.auditService.record({
      organizationId: tenant.organizationId,
      companyId: tenant.companyId,
      actorUserId: actor.identity.userId,
      action: 'campaigns.unscheduled',
      entityType: 'campaign',
      entityId: campaign.id,
      ipAddress: req.ip,
      metadata: {},
    });
    return { campaign };
  }

  @Delete(':id')
  @HttpCode(200)
  @RequirePermission(PERMISSIONS.CAMPAIGNS_MANAGE)
  public async remove(@Param('id') id: string, @CurrentActor() actor: RequestActor, @Req() req: RequestWithActor) {
    const tenant = actor.tenant!;
    await this.campaignsService.deleteDraft(tenant.organizationId, tenant.companyId, id);
    await this.auditService.record({
      organizationId: tenant.organizationId,
      companyId: tenant.companyId,
      actorUserId: actor.identity.userId,
      action: 'campaigns.deleted',
      entityType: 'campaign',
      entityId: id,
      ipAddress: req.ip,
      metadata: {},
    });
    return { success: true };
  }

  @Post(':id/duplicate')
  @HttpCode(201)
  @RequirePermission(PERMISSIONS.CAMPAIGNS_MANAGE)
  @RateLimit({ points: 20, durationSeconds: 60, keyPrefix: 'campaigns.create' })
  public async duplicate(@Param('id') id: string, @CurrentActor() actor: RequestActor, @Req() req: RequestWithActor) {
    const tenant = actor.tenant!;
    const campaign = await this.campaignsService.duplicate(tenant.organizationId, tenant.companyId, id, actor.identity.userId);
    await this.auditService.record({
      organizationId: tenant.organizationId,
      companyId: tenant.companyId,
      actorUserId: actor.identity.userId,
      action: 'campaigns.duplicated',
      entityType: 'campaign',
      entityId: campaign.id,
      ipAddress: req.ip,
      metadata: { sourceCampaignId: id, name: campaign.name },
    });
    return { campaign };
  }

  @Post(':id/retry-failed')
  @HttpCode(200)
  @RequirePermission(PERMISSIONS.CAMPAIGNS_MANAGE)
  @RateLimit({ points: 10, durationSeconds: 60, keyPrefix: 'campaigns.lifecycle' })
  public async retryFailed(@Param('id') id: string, @CurrentActor() actor: RequestActor, @Req() req: RequestWithActor) {
    const tenant = actor.tenant!;
    const { campaign, deferred } = await settleDispatch(
      this.campaignsService.retryFailed(tenant.organizationId, tenant.companyId, id),
    );
    await this.auditService.record({
      organizationId: tenant.organizationId,
      companyId: tenant.companyId,
      actorUserId: actor.identity.userId,
      action: 'campaigns.retry_requested',
      entityType: 'campaign',
      entityId: campaign.id,
      ipAddress: req.ip,
      metadata: deferred ? { dispatchDeferred: true } : {},
    });
    if (deferred) throw deferred;
    return { campaign };
  }

  @Post(':id/cancel')
  @HttpCode(200)
  @RequirePermission(PERMISSIONS.CAMPAIGNS_MANAGE)
  @RateLimit({ points: 20, durationSeconds: 60, keyPrefix: 'campaigns.lifecycle' })
  public async cancel(@Param('id') id: string, @CurrentActor() actor: RequestActor) {
    const tenant = actor.tenant!;
    const campaign = await this.campaignsService.cancel(tenant.organizationId, tenant.companyId, id);
    return { campaign };
  }

  @Get(':id/report')
  @RequirePermission(PERMISSIONS.CAMPAIGNS_VIEW)
  public async report(@Param('id') id: string, @Query() query: unknown, @CurrentActor() actor: RequestActor) {
    const parsed = listCampaignRecipientsQuerySchema.safeParse(query);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.issues.map((issue) => issue.message).join(' '));
    }
    const tenant = actor.tenant!;
    const report = await this.campaignsService.getReport(tenant.organizationId, tenant.companyId, id, parsed.data);
    return { report };
  }

  private async recordCreated(
    tenant: NonNullable<RequestActor['tenant']>,
    actor: RequestActor,
    req: RequestWithActor,
    campaignId: string,
    name: string,
  ): Promise<void> {
    await this.auditService.record({
      organizationId: tenant.organizationId,
      companyId: tenant.companyId,
      actorUserId: actor.identity.userId,
      action: 'campaigns.created',
      entityType: 'campaign',
      entityId: campaignId,
      ipAddress: req.ip,
      metadata: { name },
    });
  }
}
