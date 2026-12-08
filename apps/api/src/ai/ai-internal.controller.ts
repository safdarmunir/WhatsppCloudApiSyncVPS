import { Body, Controller, HttpCode, Post, UseGuards } from '@nestjs/common';
import { InternalRouteExposureGuard } from '../common/internal-route-exposure.guard';
import { InternalWorkerGuard } from '../common/internal-worker.guard';
import { AiQueueService } from './ai-queue.service';
import { AiResponseService } from './ai-response.service';

interface RunBody {
  organizationId?: string;
  companyId?: string;
  messageId?: string;
  attempt?: number;
}

/**
 * Worker-only execution endpoint for AI responses, called by apps/worker's
 * `ai-response` consumer. Refused on every public hostname; the worker secret
 * is the authentication.
 */
@Controller('internal/ai')
// Order matters: the exposure check answers 404 before authentication runs.
@UseGuards(InternalRouteExposureGuard, InternalWorkerGuard)
export class AiInternalController {
  public constructor(
    private readonly responses: AiResponseService,
    private readonly queue: AiQueueService,
  ) {}

  /**
   * Generates and (when eligible) sends one AI reply.
   *
   * Returns 2xx for every recorded outcome, including a failure — the retry
   * schedule belongs to this endpoint, not to BullMQ, so the queue only
   * retries when the API itself could not be reached. A transient provider
   * failure is re-enqueued here with the next attempt number.
   */
  @Post('respond')
  @HttpCode(200)
  public async respond(@Body() body: RunBody) {
    const { organizationId, companyId, messageId } = body;
    if (!organizationId || !companyId || !messageId) {
      return { ok: true, outcome: 'SKIPPED' };
    }
    const attempt = body.attempt ?? 1;
    const result = await this.responses.runForMessage({ organizationId, companyId, messageId, attempt });

    if (result.outcome === 'RETRY') {
      await this.queue.enqueue(
        { organizationId, companyId, messageId, attempt: attempt + 1 },
        { delayMs: result.retryAfterMs ?? 30_000 },
      );
      return { ok: true, outcome: 'RETRY', generationId: result.generationId };
    }
    return { ok: true, outcome: result.outcome, generationId: result.generationId, errorCode: result.errorCode };
  }
}
