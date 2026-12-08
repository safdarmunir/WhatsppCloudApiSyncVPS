import { Controller, HttpCode, Param, ParseUUIDPipe, Post, UseGuards } from '@nestjs/common';
import { InternalRouteExposureGuard } from '../common/internal-route-exposure.guard';
import { InternalWorkerGuard } from '../common/internal-worker.guard';
import { WebhooksService } from './webhooks.service';

/**
 * The execution endpoint for webhook business logic. Called only by
 * apps/worker's `meta-webhook-processing` consumer (see
 * apps/worker/src/webhook-queue.ts) — never by Meta, a browser, or the web
 * BFF.
 *
 * It exists because the worker holds no database or domain code of its own:
 * like campaign ticks, the worker owns *when* a job runs and apps/api owns
 * *what* it does. Authorization is the shared worker bearer secret; the only
 * input is an event id, and everything else (payload, tenant) is loaded from
 * the durable row.
 */
@Controller('internal/webhooks')
// Order matters: the exposure check answers 404 before authentication runs.
@UseGuards(InternalRouteExposureGuard, InternalWorkerGuard)
export class WebhooksInternalController {
  public constructor(private readonly webhooksService: WebhooksService) {}

  /**
   * Claims and processes one stored webhook event. Idempotent: a duplicate
   * or re-delivered job for an event that is already processed, abandoned,
   * or held by a live claim returns `skipped` without doing anything.
   *
   * A 2xx is returned for every recorded outcome, including a processing
   * failure — that retry is owned by the event's database state, not by
   * BullMQ. Only an inability to run the claim at all surfaces as a 5xx.
   */
  @Post('events/:id/process')
  @HttpCode(200)
  public async process(@Param('id', new ParseUUIDPipe()) id: string) {
    const outcome = await this.webhooksService.processQueuedEvent(id);
    return { ok: true, outcome };
  }
}
