import { Controller, HttpCode, Param, ParseUUIDPipe, Post, ServiceUnavailableException, UseGuards } from '@nestjs/common';
import { InternalRouteExposureGuard } from '../common/internal-route-exposure.guard';
import { InternalWorkerGuard } from '../common/internal-worker.guard';
import { AutomationEngineService } from './automation-engine.service';

/**
 * Worker-only execution endpoints for automations, called by apps/worker's
 * `automation-step` consumer and its maintenance sweep. Refused on every
 * public hostname; the worker secret is the authentication.
 */
@Controller('internal/automations')
// Order matters: the exposure check answers 404 before authentication runs.
@UseGuards(InternalRouteExposureGuard, InternalWorkerGuard)
export class AutomationsInternalController {
  public constructor(private readonly engine: AutomationEngineService) {}

  /**
   * Advances one run by one step. Returns 2xx for every recorded outcome —
   * including a failed step, whose retry schedule lives in the database — so
   * BullMQ only retries when this call itself could not run.
   */
  @Post('runs/:id/step')
  @HttpCode(200)
  public async step(@Param('id', new ParseUUIDPipe()) id: string) {
    return { ok: true, outcome: await this.engine.executeStep(id) };
  }

  @Post('sweep')
  @HttpCode(200)
  public async sweep() {
    const result = await this.engine.sweep();
    if (result.enqueueFailed) throw new ServiceUnavailableException({ ok: false, ...result });
    return { ok: true, ...result };
  }
}
