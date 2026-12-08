import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import {
  adminCampaignsQuerySchema,
  adminPaymentsQuerySchema,
  adminPlanActionSchema,
  adminRejectSchema,
  adminWorkspacesQuerySchema,
  grantOutboundAllowanceSchema,
  rejectPaymentSchema,
  revokeOutboundAllowanceSchema,
  type RequestActor,
} from '@cloudvision/shared';
import { SessionGuard, type RequestWithActor } from '../common/session.guard';
import { SuperAdminGuard } from '../common/super-admin.guard';
import { CurrentActor } from '../common/current-actor.decorator';
import { AuditService } from '../audit/audit.service';
import { BillingService } from '../billing/billing.service';
import { OutboundMessageQuotaService } from '../entitlements/outbound-message-quota.service';
import { sendReceipt } from '../billing/billing.controller';
import { AdminService, type WorkspaceRef } from './admin.service';

/**
 * Every route here requires a platform-level SUPER_ADMIN (SuperAdminGuard)
 * — never a workspace role. Every mutating action is audited against the
 * *target* workspace it touched (never the actor's own tenant, since a
 * Super Admin has none by design).
 */
@Controller('admin')
@UseGuards(SessionGuard, SuperAdminGuard)
export class AdminController {
  public constructor(
    private readonly adminService: AdminService,
    private readonly auditService: AuditService,
    private readonly billingService: BillingService,
    private readonly outboundQuota: OutboundMessageQuotaService,
  ) {}

  // --- Outbound message quota (SUPER_ADMIN only) ----------------------------

  /** Base plan limit, admin allowance, effective limit, usage and grant history. */
  @Get('workspaces/:companyId/outbound-quota')
  public async outboundQuotaView(@Param('companyId', new ParseUUIDPipe()) companyId: string) {
    return { quota: await this.outboundQuota.adminView(companyId) };
  }

  /**
   * Grants extra outbound capacity on top of the workspace's plan. The shared
   * Plan row is never touched, and recorded usage is never reset — only the
   * ceiling moves, so a blocked workspace can send again immediately.
   */
  @Post('workspaces/:companyId/outbound-quota/allowance')
  @HttpCode(201)
  public async grantOutboundAllowance(
    @Param('companyId', new ParseUUIDPipe()) companyId: string,
    @Body() body: unknown,
    @CurrentActor() actor: RequestActor,
    @Req() req: RequestWithActor,
  ) {
    const parsed = grantOutboundAllowanceSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.issues.map((issue) => issue.message).join(' '));
    }
    const { grant, organizationId } = await this.outboundQuota.grantAllowance({
      companyId,
      additionalMessages: parsed.data.additionalMessages,
      reason: parsed.data.reason,
      scope: parsed.data.scope,
      grantedByUserId: actor.identity.userId,
    });

    await this.auditService.record({
      organizationId,
      companyId,
      actorUserId: actor.identity.userId,
      action: 'admin.outbound_quota_granted',
      entityType: 'outbound_quota_allowance',
      entityId: grant.id,
      ipAddress: req.ip,
      metadata: {
        additionalMessages: grant.additionalMessages,
        scope: grant.scope,
        reason: grant.reason,
      },
    });
    return { grant, quota: await this.outboundQuota.adminView(companyId) };
  }

  /** Withdraws a grant. The row is retained so the audit trail stays complete. */
  @Post('outbound-quota/allowance/:allowanceId/revoke')
  @HttpCode(200)
  public async revokeOutboundAllowance(
    @Param('allowanceId', new ParseUUIDPipe()) allowanceId: string,
    @Body() body: unknown,
    @CurrentActor() actor: RequestActor,
    @Req() req: RequestWithActor,
  ) {
    const parsed = revokeOutboundAllowanceSchema.safeParse(body ?? {});
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.issues.map((issue) => issue.message).join(' '));
    }
    const { grant, organizationId, companyId } = await this.outboundQuota.revokeAllowance(
      allowanceId,
      actor.identity.userId,
      parsed.data.reason,
    );
    await this.auditService.record({
      organizationId,
      companyId,
      actorUserId: actor.identity.userId,
      action: 'admin.outbound_quota_revoked',
      entityType: 'outbound_quota_allowance',
      entityId: grant.id,
      ipAddress: req.ip,
      metadata: {
        additionalMessages: grant.additionalMessages,
        reason: parsed.data.reason ?? null,
      },
    });
    return { grant };
  }

  // --- Manual payment review ------------------------------------------------

  /**
   * The payment verification queue. PENDING first, then newest — every
   * submission across every workspace, which only a SUPER_ADMIN may see.
   */
  @Get('payments')
  public async payments(@Query() query: unknown) {
    const parsed = adminPaymentsQuerySchema.safeParse(query);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.issues.map((issue) => issue.message).join(' '));
    }
    return this.billingService.listForAdmin(parsed.data);
  }

  /** The uploaded receipt, served only to a SUPER_ADMIN. */
  @Get('payments/:submissionId/receipt')
  public async paymentReceipt(
    @Param('submissionId', new ParseUUIDPipe()) submissionId: string,
    @Res() res: Response,
  ) {
    sendReceipt(res, await this.billingService.getReceiptForAdmin(submissionId));
  }

  /**
   * Approve a payment and activate the workspace on the plan it was paid
   * for. The only path in the system from a payment to an ACTIVE
   * subscription, and idempotent so a double click is harmless.
   */
  @Post('payments/:submissionId/approve')
  @HttpCode(200)
  public async approvePayment(
    @Param('submissionId', new ParseUUIDPipe()) submissionId: string,
    @CurrentActor() actor: RequestActor,
    @Req() req: RequestWithActor,
  ) {
    const { submission, organizationId, companyId } = await this.billingService.approveSubmission(
      submissionId,
      actor.identity.userId,
    );
    // Audited against the workspace it activated, matching every other
    // admin action here — a SUPER_ADMIN has no tenant of their own.
    await this.auditService.record({
      organizationId,
      companyId,
      actorUserId: actor.identity.userId,
      action: 'admin.payment_approved',
      entityType: 'payment_submission',
      entityId: submission.id,
      ipAddress: req.ip,
      metadata: { planCode: submission.planCode, amount: submission.amount },
    });
    return { submission };
  }

  /** Reject a payment. A reason is required and is shown to the customer. */
  @Post('payments/:submissionId/reject')
  @HttpCode(200)
  public async rejectPayment(
    @Param('submissionId', new ParseUUIDPipe()) submissionId: string,
    @Body() body: unknown,
    @CurrentActor() actor: RequestActor,
    @Req() req: RequestWithActor,
  ) {
    const parsed = rejectPaymentSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.issues.map((issue) => issue.message).join(' '));
    }
    const { submission, organizationId, companyId } = await this.billingService.rejectSubmission(
      submissionId,
      actor.identity.userId,
      parsed.data.reason,
    );
    await this.auditService.record({
      organizationId,
      companyId,
      actorUserId: actor.identity.userId,
      action: 'admin.payment_rejected',
      entityType: 'payment_submission',
      entityId: submission.id,
      ipAddress: req.ip,
      metadata: { planCode: submission.planCode, reason: parsed.data.reason },
    });
    return { submission };
  }

  @Get('metrics')
  public async metrics() {
    return this.adminService.getMetrics();
  }

  @Get('workspaces')
  public async workspaces(@Query() query: unknown) {
    const parsed = adminWorkspacesQuerySchema.safeParse(query);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.issues.map((issue) => issue.message).join(' '));
    }
    return this.adminService.listWorkspaces(parsed.data);
  }

  /**
   * Dedicated, always-fetch-this-first endpoint for the "Pending
   * Applications" section — deliberately separate from GET /workspaces so
   * the frontend never has to reconstruct the PENDING_APPROVAL filter
   * itself, and a new application is never missed by whatever search/filter
   * state the general table happens to be in.
   */
  @Get('applications')
  public async applications() {
    const applications = await this.adminService.listPendingApplications();
    return { applications };
  }

  @Get('campaigns')
  public async campaigns(@Query() query: unknown) {
    const parsed = adminCampaignsQuerySchema.safeParse(query);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.issues.map((issue) => issue.message).join(' '));
    }
    return this.adminService.listCampaigns(parsed.data);
  }

  @Post('users/:userId/verify-email')
  @HttpCode(200)
  public async verifyEmail(
    @Param('userId') userId: string,
    @CurrentActor() actor: RequestActor,
    @Req() req: RequestWithActor,
  ) {
    const touched = await this.adminService.verifyUserEmail(userId);
    await this.auditEach(touched, actor, req, 'admin.user_email_verified', 'user', userId);
    return { ok: true };
  }

  @Post('workspaces/:companyId/approve')
  @HttpCode(200)
  public async approve(
    @Param('companyId') companyId: string,
    @CurrentActor() actor: RequestActor,
    @Req() req: RequestWithActor,
  ) {
    const ref = await this.adminService.approveWorkspace(companyId, actor.identity.userId);
    await this.auditEach(
      [ref],
      actor,
      req,
      'admin.workspace_approved',
      'workspace_subscription',
      companyId,
    );
    return { ok: true };
  }

  @Post('workspaces/:companyId/reject')
  @HttpCode(200)
  public async reject(
    @Param('companyId') companyId: string,
    @Body() body: unknown,
    @CurrentActor() actor: RequestActor,
    @Req() req: RequestWithActor,
  ) {
    const parsed = adminRejectSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.issues.map((issue) => issue.message).join(' '));
    }
    const ref = await this.adminService.rejectWorkspace(companyId, parsed.data.reason);
    await this.auditEach(
      [ref],
      actor,
      req,
      'admin.workspace_rejected',
      'workspace_subscription',
      companyId,
      {
        reason: parsed.data.reason,
      },
    );
    return { ok: true };
  }

  @Post('workspaces/:companyId/suspend')
  @HttpCode(200)
  public async suspend(
    @Param('companyId') companyId: string,
    @CurrentActor() actor: RequestActor,
    @Req() req: RequestWithActor,
  ) {
    const ref = await this.adminService.suspendWorkspace(companyId);
    await this.auditEach(
      [ref],
      actor,
      req,
      'admin.workspace_suspended',
      'workspace_subscription',
      companyId,
    );
    return { ok: true };
  }

  @Post('workspaces/:companyId/reactivate')
  @HttpCode(200)
  public async reactivate(
    @Param('companyId') companyId: string,
    @CurrentActor() actor: RequestActor,
    @Req() req: RequestWithActor,
  ) {
    const ref = await this.adminService.reactivateWorkspace(companyId);
    await this.auditEach(
      [ref],
      actor,
      req,
      'admin.workspace_reactivated',
      'workspace_subscription',
      companyId,
    );
    return { ok: true };
  }

  @Post('workspaces/:companyId/archive')
  @HttpCode(200)
  public async archive(
    @Param('companyId') companyId: string,
    @CurrentActor() actor: RequestActor,
    @Req() req: RequestWithActor,
  ) {
    const ref = await this.adminService.archiveWorkspace(companyId);
    await this.auditEach([ref], actor, req, 'admin.workspace_archived', 'workspace', companyId);
    return { ok: true };
  }

  @Post('workspaces/:companyId/restore')
  @HttpCode(200)
  public async restore(
    @Param('companyId') companyId: string,
    @CurrentActor() actor: RequestActor,
    @Req() req: RequestWithActor,
  ) {
    const ref = await this.adminService.restoreWorkspace(companyId);
    await this.auditEach([ref], actor, req, 'admin.workspace_restored', 'workspace', companyId);
    return { ok: true };
  }

  @Post('workspaces/:companyId/change-plan')
  @HttpCode(200)
  public async changePlan(
    @Param('companyId') companyId: string,
    @Body() body: unknown,
    @CurrentActor() actor: RequestActor,
    @Req() req: RequestWithActor,
  ) {
    const parsed = adminPlanActionSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.issues.map((issue) => issue.message).join(' '));
    }
    const ref = await this.adminService.changePlan(
      companyId,
      parsed.data.planCode,
      actor.identity.userId,
    );
    await this.auditEach(
      [ref],
      actor,
      req,
      'admin.workspace_plan_changed',
      'workspace_subscription',
      companyId,
      {
        planCode: parsed.data.planCode,
      },
    );
    return { ok: true };
  }

  private async auditEach(
    refs: WorkspaceRef[],
    actor: RequestActor,
    req: RequestWithActor,
    action: string,
    entityType: string,
    entityId: string,
    metadata: Record<string, unknown> = {},
  ): Promise<void> {
    await Promise.all(
      refs.map((ref) =>
        this.auditService.record({
          organizationId: ref.organizationId,
          companyId: ref.companyId,
          actorUserId: actor.identity.userId,
          action,
          entityType,
          entityId,
          ipAddress: req.ip,
          metadata,
        }),
      ),
    );
  }
}
