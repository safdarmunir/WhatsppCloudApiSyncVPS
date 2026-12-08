import { Controller, HttpCode, Param, ParseUUIDPipe, Post, ServiceUnavailableException, UseGuards } from '@nestjs/common';
import { InternalRouteExposureGuard } from '../common/internal-route-exposure.guard';
import { InternalWorkerGuard } from '../common/internal-worker.guard';
import { OutboundWebhookDeliveryService } from './outbound-webhook-delivery.service';

/**
 * Worker-only execution endpoints for outbound webhooks, called by
 * apps/worker's `outbound-webhook-delivery` consumer and maintenance sweep.
 * Refused on every public hostname (see Step 4); the worker secret is the
 * authentication.
 */
@Controller('internal/outbound-webhooks')
// Order matters: the exposure check answers 404 before authentication runs.
@UseGuards(InternalRouteExposureGuard, InternalWorkerGuard)
export class OutboundWebhooksInternalController {
  public constructor(private readonly deliveries: OutboundWebhookDeliveryService) {}

  /**
   * Claims and attempts one delivery. A 2xx is returned for every recorded
   * outcome — including a failed or retry-scheduled attempt, whose retry is
   * owned by the database — so BullMQ only retries when this call itself
   * could not run.
   */
  @Post('deliveries/:id/attempt')
  @HttpCode(200)
  public async attempt(@Param('id', new ParseUUIDPipe()) id: string) {
    return { ok: true, outcome: await this.deliveries.attempt(id) };
  }

  @Post('sweep')
  @HttpCode(200)
  public async sweep() {
    const result = await this.deliveries.sweep();
    if (result.enqueueFailed) throw new ServiceUnavailableException({ ok: false, ...result });
    return { ok: true, ...result };
  }
}
