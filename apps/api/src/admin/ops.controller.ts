import { BadRequestException, Controller, Get, HttpCode, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import type { RequestActor } from '@cloudvision/shared';
import { SessionGuard, type RequestWithActor } from '../common/session.guard';
import { SuperAdminGuard } from '../common/super-admin.guard';
import { CurrentActor } from '../common/current-actor.decorator';
import { AuditService } from '../audit/audit.service';
import { OpsService } from './ops.service';

/**
 * Platform operations surface: what failed, and can it be safely replayed?
 *
 * SUPER_ADMIN only (SessionGuard + SuperAdminGuard), matching the rest of
 * /admin. This is deliberately platform-wide rather than tenant-scoped — it
 * exists to answer "is anything stuck anywhere?" — but it grants no tenant
 * route any cross-tenant reach, and it never returns webhook payloads or
 * message content.
 */
@Controller('admin/ops')
@UseGuards(SessionGuard, SuperAdminGuard)
export class OpsController {
  public constructor(
    private readonly opsService: OpsService,
    private readonly auditService: AuditService,
  ) {}

  /** Queue depths, recently failed jobs, and webhook failure counters. */
  @Get('dead-letter')
  public async deadLetter() {
    return this.opsService.getDeadLetterOverview();
  }

  /** Webhook events in a terminal-ish state. `status` is FAILED or ABANDONED. */
  @Get('webhook-events')
  public async webhookEvents(@Query('status') status?: string, @Query('limit') limit?: string) {
    const normalized = (status ?? 'ABANDONED').toUpperCase();
    if (normalized !== 'FAILED' && normalized !== 'ABANDONED') {
      throw new BadRequestException('status must be FAILED or ABANDONED.');
    }
    const parsedLimit = limit ? Number(limit) : 50;
    if (!Number.isFinite(parsedLimit) || parsedLimit < 1) {
      throw new BadRequestException('limit must be a positive number.');
    }
    const events = await this.opsService.listWebhookEvents(normalized, parsedLimit);
    return { events, total: events.length };
  }

  /**
   * Puts an ABANDONED webhook event back in the replay queue. Idempotent
   * processing means this cannot duplicate a message.
   */
  @Post('webhook-events/:id/requeue')
  @HttpCode(200)
  public async requeueWebhookEvent(
    @Param('id') id: string,
    @CurrentActor() actor: RequestActor,
    @Req() req: RequestWithActor,
  ) {
    const result = await this.opsService.requeueWebhookEvent(id);
    await this.auditService.recordPlatformEvent({
      actorUserId: actor.identity.userId,
      action: 'ops.webhook_event_requeued',
      entityType: 'meta_webhook_event',
      entityId: id,
      ipAddress: req.ip,
    });
    return result;
  }

  /** Runs the webhook replay sweep immediately instead of waiting for the timer. */
  @Post('webhook-events/replay')
  @HttpCode(200)
  public async replayNow(@CurrentActor() actor: RequestActor, @Req() req: RequestWithActor) {
    const result = await this.opsService.replayWebhooksNow();
    await this.auditService.recordPlatformEvent({
      actorUserId: actor.identity.userId,
      action: 'ops.webhook_replay_triggered',
      entityType: 'meta_webhook_event',
      ipAddress: req.ip,
      metadata: result as unknown as Record<string, unknown>,
    });
    return result;
  }

  /** Retries one failed BullMQ job. Campaign ticks are idempotent. */
  @Post('jobs/:jobId/retry')
  @HttpCode(200)
  public async retryJob(
    @Param('jobId') jobId: string,
    @CurrentActor() actor: RequestActor,
    @Req() req: RequestWithActor,
  ) {
    const result = await this.opsService.retryFailedJob(jobId);
    await this.auditService.recordPlatformEvent({
      actorUserId: actor.identity.userId,
      action: 'ops.failed_job_retried',
      entityType: 'queue_job',
      entityId: jobId,
      ipAddress: req.ip,
    });
    return result;
  }
}
