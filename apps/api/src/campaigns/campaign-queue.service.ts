import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit, Optional, ServiceUnavailableException } from '@nestjs/common';
import { Queue } from 'bullmq';
import IORedis from 'ioredis';
import { queuePrefixFromEnv } from '@cloudvision/shared';
import { loadEnv } from '../env';
import { buildCampaignTickJobId, withQueueTimeout } from '../common/bullmq-jobs';

/** Must match apps/worker's CAMPAIGN_QUEUE_NAME exactly. */
export const CAMPAIGN_QUEUE_NAME = 'campaign-dispatch';
/** Must match apps/worker's MAINTENANCE_QUEUE_NAME exactly. */
export const MAINTENANCE_QUEUE_NAME = 'platform-maintenance';

/**
 * Repeatable maintenance job names. Both are cheap reconciliation sweeps
 * that call back into this API; see CampaignRecoveryService and
 * WebhookReplayService.
 */
export const CAMPAIGN_SWEEP_JOB = 'campaign-recovery-sweep';
export const WEBHOOK_REPLAY_JOB = 'webhook-replay-sweep';

export interface CampaignTickJobData {
  campaignId: string;
  /**
   * The Campaign.dispatchRunId this tick was created under. The dispatch
   * service refuses to act when it no longer matches the row, which is what
   * makes a superseded chain die quietly instead of racing the live one.
   */
  dispatchRunId: string;
  /** Position in this chain — only ever used to build a unique jobId. */
  sequence: number;
}

/**
 * BullMQ job retries for a campaign tick.
 *
 * A tick is idempotent by construction (it claims recipients atomically and
 * skips anything already SENT), so re-running one is safe. Five attempts
 * with exponential backoff from 5s covers an API restart or a brief Redis
 * blip without hammering, and terminates rather than retrying forever — the
 * recovery sweeper is the backstop if every attempt is exhausted.
 */
const TICK_ATTEMPTS = 5;
const TICK_BACKOFF_MS = 5_000;

/**
 * Failed ticks are retained (not removed) so an operator can see why a
 * chain died. Bounded so Redis cannot grow without limit.
 */
const KEEP_FAILED_JOBS = 500;

/** Optional override for the Redis URL (tests point it at an unreachable host). */
export const CAMPAIGN_QUEUE_REDIS_URL = Symbol('CAMPAIGN_QUEUE_REDIS_URL');

/**
 * A tick job could not be confirmed as created in BullMQ (Redis unreachable,
 * timed out, or the add was rejected). Thrown — never swallowed — so no caller
 * can treat a campaign as dispatched when its tick does not exist. Maps to
 * 503 for the worker-authenticated internal endpoints.
 */
export class CampaignTickEnqueueError extends ServiceUnavailableException {
  public constructor(
    public readonly campaignId: string,
    public readonly dispatchRunId: string,
    public readonly sequence: number,
    public readonly jobId: string | null,
    public readonly reason: string,
  ) {
    super(`Could not enqueue dispatch tick for campaign ${campaignId}: ${reason}`);
    this.name = 'CampaignTickEnqueueError';
  }
}

/**
 * Thin BullMQ producer — apps/worker is the consumer (see
 * apps/worker/src/campaign-queue.ts).
 *
 * ## Why job ids look like this
 * A campaign is dispatched by a self-rescheduling chain of "tick" jobs. A
 * single fixed jobId per campaign cannot work: the running tick enqueues its
 * own successor while it is still active, and BullMQ would reject the
 * duplicate id. So the id carries the dispatch generation *and* the position
 * in the chain (built and validated by buildCampaignTickJobId):
 *
 *     campaign-tick_<campaignId>_<dispatchRunId>_<sequence>
 *
 * That gives two independent guarantees:
 *   - Within a generation, enqueueing the same tick twice is a no-op —
 *     BullMQ ignores an add whose jobId already exists.
 *   - Across generations, a superseded chain cannot collide with the live
 *     one, and its ticks no-op on the dispatchRunId check anyway.
 */
@Injectable()
export class CampaignQueueService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(CampaignQueueService.name);
  private readonly connection: IORedis;
  private readonly queue: Queue<CampaignTickJobData>;
  private readonly maintenanceQueue: Queue;

  public constructor(@Optional() @Inject(CAMPAIGN_QUEUE_REDIS_URL) redisUrl?: string) {
    // BullMQ requires maxRetriesPerRequest: null for its blocking commands
    // (same requirement apps/worker's createRedisConnection documents).
    this.connection = new IORedis(redisUrl ?? loadEnv().REDIS_URL, { maxRetriesPerRequest: null });
    // An ioredis client emits 'error' asynchronously; with no listener Node
    // treats it as an unhandled 'error' event and terminates the process.
    // Redis being briefly unreachable must degrade enqueueing, never kill
    // the API.
    this.connection.on('error', (error: Error) => {
      this.logger.error(`Campaign queue Redis connection error: ${error.message}`);
    });
    const prefix = queuePrefixFromEnv();
    this.queue = new Queue<CampaignTickJobData>(CAMPAIGN_QUEUE_NAME, { connection: this.connection, prefix });
    this.maintenanceQueue = new Queue(MAINTENANCE_QUEUE_NAME, { connection: this.connection, prefix });
    for (const queue of [this.queue, this.maintenanceQueue]) {
      queue.on('error', (error: Error) => {
        this.logger.error(`Campaign queue error: ${error.message}`);
      });
    }
  }

  public buildTickJobId(campaignId: string, dispatchRunId: string, sequence: number): string {
    return buildCampaignTickJobId(campaignId, dispatchRunId, sequence);
  }

  /**
   * Enqueues one tick. Safe to call concurrently for the same logical tick:
   * the deterministic jobId makes the second add a no-op.
   *
   * Throws CampaignTickEnqueueError when the job cannot be confirmed as
   * created — including an invalid id and an unreachable Redis (bounded by
   * QUEUE_CALL_TIMEOUT_MS instead of hanging). It used to swallow every
   * error, which hid that BullMQ rejected every tick id: campaigns looked
   * queued while no tick ever existed. Callers go through
   * CampaignTickScheduler, which records the failure durably so the recovery
   * sweep retries it. A timed-out add may still land once Redis reconnects;
   * the deterministic id and the dispatchRunId fence make that harmless.
   */
  public async enqueueTick(
    campaignId: string,
    dispatchRunId: string,
    sequence: number,
    delayMs = 0,
  ): Promise<void> {
    let jobId: string | null = null;
    try {
      jobId = this.buildTickJobId(campaignId, dispatchRunId, sequence);
      await withQueueTimeout(
        this.queue.add(
          'tick',
          { campaignId, dispatchRunId, sequence },
          {
            jobId,
            delay: Math.max(0, delayMs),
            attempts: TICK_ATTEMPTS,
            backoff: { type: 'exponential', delay: TICK_BACKOFF_MS },
            removeOnComplete: true,
            removeOnFail: KEEP_FAILED_JOBS,
          },
        ),
      );
    } catch (error) {
      throw new CampaignTickEnqueueError(
        campaignId,
        dispatchRunId,
        sequence,
        jobId,
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  /**
   * Best-effort removal of a not-yet-run tick (used when a campaign is
   * unscheduled). Correctness never depends on this succeeding — the
   * dispatchRunId fence already neutralises a stale job. This just avoids
   * leaving a pointless delayed job sitting in Redis until its scheduled
   * time.
   */
  public async removePendingTick(
    campaignId: string,
    dispatchRunId: string,
    sequence: number,
  ): Promise<void> {
    try {
      const jobId = this.buildTickJobId(campaignId, dispatchRunId, sequence);
      // Bounded: housekeeping must never hang a user request on a Redis outage.
      const job = await withQueueTimeout(this.queue.getJob(jobId));
      // Only remove a job that has not started; removing an active job would
      // throw and is pointless anyway.
      if (job && !(await withQueueTimeout(job.isActive()))) {
        await withQueueTimeout(job.remove());
      }
    } catch (error) {
      this.logger.warn(
        `Could not remove pending tick for campaign ${campaignId} run ${dispatchRunId} #${sequence}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  /**
   * Registers the two reconciliation sweeps as BullMQ repeatable jobs.
   * Repeatable jobs are keyed by name + pattern, so calling this on every
   * API boot re-registers the same schedule rather than accumulating
   * duplicates.
   */
  public async ensureMaintenanceSchedules(everyMs: number): Promise<void> {
    for (const jobName of [CAMPAIGN_SWEEP_JOB, WEBHOOK_REPLAY_JOB]) {
      try {
        await this.maintenanceQueue.add(
          jobName,
          {},
          {
            repeat: { every: everyMs },
            // A sweep is a "catch up to current state" operation — running a
            // backlog of missed ones would be pure waste.
            removeOnComplete: true,
            removeOnFail: 50,
          },
        );
      } catch (error) {
        this.logger.error(
          `Failed to register repeatable job ${jobName}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  /**
   * How often the reconciliation sweeps run. Frequent enough that a dead
   * dispatch chain or a failed webhook is picked up in about a minute, cheap
   * enough that an idle platform barely notices (both sweeps are indexed
   * queries that usually match nothing).
   */
  private static readonly MAINTENANCE_INTERVAL_MS = 60_000;

  public async onModuleInit(): Promise<void> {
    // Skipped under test: the integration suite builds a Nest app per file
    // and never runs the maintenance worker, so registering repeatable jobs
    // would only write scheduler keys into the shared test Redis.
    if (loadEnv().NODE_ENV === 'test') return;
    await this.ensureMaintenanceSchedules(CampaignQueueService.MAINTENANCE_INTERVAL_MS);
  }

  // ---------------------------------------------------------------------
  // Operational read/repair surface (Phase 3). Consumed by OpsService behind
  // SuperAdminGuard — never by a tenant-facing route.
  // ---------------------------------------------------------------------

  public async getQueueCounts(): Promise<
    Array<{ queue: string; waiting: number; active: number; delayed: number; failed: number }>
  > {
    const result: Array<{ queue: string; waiting: number; active: number; delayed: number; failed: number }> = [];
    for (const [name, queue] of [
      [CAMPAIGN_QUEUE_NAME, this.queue],
      [MAINTENANCE_QUEUE_NAME, this.maintenanceQueue],
    ] as const) {
      try {
        const counts = await queue.getJobCounts('waiting', 'active', 'delayed', 'failed');
        result.push({
          queue: name,
          waiting: counts.waiting ?? 0,
          active: counts.active ?? 0,
          delayed: counts.delayed ?? 0,
          failed: counts.failed ?? 0,
        });
      } catch (error) {
        this.logger.error(
          `Could not read counts for queue ${name}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    return result;
  }

  /**
   * Failed jobs across both queues, newest first.
   *
   * Returns identifiers and the truncated failure reason only — never the
   * whole job payload, and never a stack trace.
   */
  public async getFailedJobs(limit: number): Promise<
    Array<{
      id: string;
      name: string;
      queue: string;
      attemptsMade: number;
      failedReason: string | null;
      failedAt: string | null;
      campaignId: string | null;
    }>
  > {
    const collected: Array<{
      id: string;
      name: string;
      queue: string;
      attemptsMade: number;
      failedReason: string | null;
      failedAt: string | null;
      campaignId: string | null;
    }> = [];

    for (const [name, queue] of [
      [CAMPAIGN_QUEUE_NAME, this.queue],
      [MAINTENANCE_QUEUE_NAME, this.maintenanceQueue],
    ] as const) {
      try {
        const jobs = await queue.getFailed(0, Math.max(0, limit - 1));
        for (const job of jobs) {
          const data = (job.data ?? {}) as { campaignId?: string };
          collected.push({
            id: String(job.id ?? ''),
            name: job.name,
            queue: name,
            attemptsMade: job.attemptsMade,
            failedReason: job.failedReason ? job.failedReason.slice(0, 300) : null,
            failedAt: job.finishedOn ? new Date(job.finishedOn).toISOString() : null,
            campaignId: typeof data.campaignId === 'string' ? data.campaignId : null,
          });
        }
      } catch (error) {
        this.logger.error(
          `Could not read failed jobs for queue ${name}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    return collected
      .sort((a, b) => (b.failedAt ?? '').localeCompare(a.failedAt ?? ''))
      .slice(0, limit);
  }

  /** Moves one failed job back to waiting. Ticks are idempotent, so this cannot double-send. */
  public async retryFailedJob(jobId: string): Promise<boolean> {
    for (const queue of [this.queue, this.maintenanceQueue]) {
      const job = await queue.getJob(jobId);
      if (job && (await job.isFailed())) {
        await job.retry();
        return true;
      }
    }
    return false;
  }

  public async onModuleDestroy(): Promise<void> {
    await this.queue.close();
    await this.maintenanceQueue.close();
    this.connection.disconnect();
  }
}
