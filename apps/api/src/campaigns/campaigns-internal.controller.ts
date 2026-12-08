import {
  BadRequestException,
  Body,
  Controller,
  HttpCode,
  Param,
  Post,
  ServiceUnavailableException,
  UseGuards,
} from '@nestjs/common';
import { z } from 'zod';
import { InternalRouteExposureGuard } from '../common/internal-route-exposure.guard';
import { InternalWorkerGuard } from '../common/internal-worker.guard';
import { WebhooksService } from '../webhooks/webhooks.service';
import { CampaignDispatchService } from './campaign-dispatch.service';
import { CampaignRecoveryService } from './campaign-recovery.service';

/**
 * Body of a tick callback. The dispatch generation is optional so a job
 * enqueued by an older API build (still sitting in Redis across a deploy)
 * keeps working — the dispatch service adopts the campaign's current
 * generation in that case rather than bypassing the fence.
 */
const tickBodySchema = z.object({
  dispatchRunId: z.string().uuid().optional(),
  sequence: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
});

/**
 * Called only by apps/worker's BullMQ consumer (see
 * apps/worker/src/main.ts) — never by a browser or the web BFF. No
 * SessionGuard/tenant resolution here on purpose: the campaign id alone is
 * enough to load its own organizationId/companyId inside
 * CampaignDispatchService, and the sweeps are platform-wide maintenance.
 *
 * Authorization is the shared worker bearer secret (InternalWorkerGuard).
 * Tenant scoping is enforced inside each service from database-resident
 * values — never from anything on this request.
 */
@Controller('internal/campaigns')
// Order matters: the exposure check answers 404 before authentication runs.
@UseGuards(InternalRouteExposureGuard, InternalWorkerGuard)
export class CampaignsInternalController {
  public constructor(
    private readonly dispatchService: CampaignDispatchService,
    private readonly recoveryService: CampaignRecoveryService,
    private readonly webhooksService: WebhooksService,
  ) {}

  /**
   * Recovery sweep for campaigns whose dispatch chain died. Registered
   * before the `:id/tick` route so "sweep" is never parsed as a campaign id.
   */
  @Post('sweep')
  @HttpCode(200)
  public async sweep() {
    const result = await this.recoveryService.sweep();
    if (result.enqueueFailed) {
      // Surface it to the worker as a failed maintenance job rather than a
      // quiet success. The repeatable schedule retries on its own cadence.
      throw new ServiceUnavailableException({ ok: false, ...result });
    }
    return { ok: true, ...result };
  }

  /**
   * Webhook recovery sweep. Only enqueues processing jobs for events that
   * need one (due FAILED, stale RECEIVED, expired PROCESSING claims) — it
   * runs no webhook business logic. Path kept unchanged so a worker from the
   * previous build keeps working across a deploy.
   */
  @Post('webhooks/replay')
  @HttpCode(200)
  public async replayWebhooks() {
    const result = await this.webhooksService.enqueueRecoverableEvents();
    return { ok: true, ...result };
  }

  @Post(':id/tick')
  @HttpCode(200)
  public async tick(@Param('id') id: string, @Body() body: unknown) {
    const parsed = tickBodySchema.safeParse(body ?? {});
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.issues.map((issue) => issue.message).join(' '));
    }
    await this.dispatchService.processTick(id, parsed.data.dispatchRunId, parsed.data.sequence ?? 0);
    return { ok: true };
  }
}
