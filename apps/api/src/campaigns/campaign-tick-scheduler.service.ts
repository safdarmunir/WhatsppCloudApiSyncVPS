import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import type { CampaignDetail } from '@cloudvision/shared';
import { PrismaService } from '../prisma/prisma.service';
import { CampaignQueueService, CampaignTickEnqueueError } from './campaign-queue.service';

/**
 * A user action (send, schedule, resume, retry-failed) was saved, but its
 * dispatch tick could not be handed to the queue. 503, not 2xx: the side
 * effect the action exists for did not happen yet, and a success response
 * would be exactly the silent "looks scheduled, never runs" failure this
 * replaces. The body carries the saved campaign and says plainly that it will
 * start automatically — so the user does not resend or duplicate it (a resend
 * is rejected by the status guards anyway).
 */
export class CampaignDispatchDeferredException extends ServiceUnavailableException {
  public constructor(public readonly campaign: CampaignDetail) {
    super({
      statusCode: 503,
      error: 'Service Unavailable',
      code: 'CAMPAIGN_DISPATCH_DEFERRED',
      message:
        'The campaign was saved, but its dispatch could not be queued right now. ' +
        'It will start automatically once the dispatch queue is available — do not send it again.',
      campaign,
    });
    this.name = 'CampaignDispatchDeferredException';
  }
}

export interface TickRequest {
  campaignId: string;
  dispatchRunId: string;
  sequence: number;
  delayMs: number;
}

/**
 * The single path by which apps/api schedules a campaign dispatch tick.
 *
 * PostgreSQL is the source of truth for "this campaign should be
 * dispatching"; the BullMQ tick is only the delivery mechanism. So an enqueue
 * failure is never swallowed and never rolled into a pretend success:
 *
 * - the failure is logged with its campaign/run/sequence/job id;
 * - `Campaign.dispatchEnqueueFailedAt` is stamped for that dispatch run, so
 *   the missing tick is visible in the database and the recovery sweeper
 *   re-enqueues it on its next pass (it retries at the sweep's cadence, never
 *   in a tight loop);
 * - CampaignTickEnqueueError is rethrown, so every caller must decide what
 *   the failure means for it (503 to a user action, a failed worker job for a
 *   tick, an early stop for the sweep).
 *
 * The campaign's status is deliberately left as the caller set it: the user
 * asked for it to run, and that intent must survive a Redis outage.
 */
@Injectable()
export class CampaignTickScheduler {
  private readonly logger = new Logger(CampaignTickScheduler.name);

  public constructor(
    private readonly prisma: PrismaService,
    private readonly campaignQueueService: CampaignQueueService,
  ) {}

  public async schedule(tick: TickRequest): Promise<void> {
    try {
      await this.campaignQueueService.enqueueTick(tick.campaignId, tick.dispatchRunId, tick.sequence, tick.delayMs);
    } catch (error) {
      const enqueueError =
        error instanceof CampaignTickEnqueueError
          ? error
          : new CampaignTickEnqueueError(
              tick.campaignId,
              tick.dispatchRunId,
              tick.sequence,
              null,
              error instanceof Error ? error.message : String(error),
            );
      this.logger.error(
        JSON.stringify({
          event: 'campaign.tick_enqueue_failed',
          campaignId: tick.campaignId,
          dispatchRunId: tick.dispatchRunId,
          sequence: tick.sequence,
          jobId: enqueueError.jobId,
          delayMs: tick.delayMs,
          reason: enqueueError.reason,
        }),
      );
      await this.markEnqueueFailed(tick);
      throw enqueueError;
    }

    // A previous failure for this run is now resolved. Conditioned on the run
    // and on the marker being set, so the common case matches nothing.
    await this.prisma.campaign.updateMany({
      where: { id: tick.campaignId, dispatchRunId: tick.dispatchRunId, dispatchEnqueueFailedAt: { not: null } },
      data: { dispatchEnqueueFailedAt: null },
    });
  }

  private async markEnqueueFailed(tick: TickRequest): Promise<void> {
    try {
      // Only for the run that failed: if the campaign has since been paused,
      // cancelled or handed a new generation, this failure is moot.
      await this.prisma.campaign.updateMany({
        where: { id: tick.campaignId, dispatchRunId: tick.dispatchRunId },
        data: { dispatchEnqueueFailedAt: new Date() },
      });
    } catch (error) {
      // The marker only accelerates recovery; the sweeper's stalled-campaign
      // scan still finds a live campaign with no progress.
      this.logger.error(
        `Could not record tick enqueue failure for campaign ${tick.campaignId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }
}
