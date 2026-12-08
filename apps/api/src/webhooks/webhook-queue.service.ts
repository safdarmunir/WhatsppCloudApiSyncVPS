import { Inject, Injectable, Logger, OnModuleDestroy, Optional } from '@nestjs/common';
import { Queue } from 'bullmq';
import IORedis from 'ioredis';
import { queuePrefixFromEnv } from '@cloudvision/shared';
import { loadEnv } from '../env';
import { assertValidCustomJobId, QUEUE_CALL_TIMEOUT_MS, withQueueTimeout } from '../common/bullmq-jobs';

/** Must match apps/worker's WEBHOOK_PROCESSING_QUEUE_NAME exactly. */
export const WEBHOOK_PROCESSING_QUEUE_NAME = 'meta-webhook-processing';
/** Must match apps/worker's WEBHOOK_PROCESSING_JOB exactly. */
export const WEBHOOK_PROCESSING_JOB = 'process-webhook-event';

/**
 * The whole job payload. Only the durable row's id — never the webhook
 * payload, a credential or a secret. The consumer loads everything else from
 * PostgreSQL, which stays the source of truth; Redis only says "look at this
 * row".
 */
export interface WebhookProcessingJobData {
  webhookEventId: string;
}

/** Optional override for the Redis URL (tests point it at an unreachable host). */
export const WEBHOOK_QUEUE_REDIS_URL = Symbol('WEBHOOK_QUEUE_REDIS_URL');

/**
 * Upper bound on one enqueue.
 *
 * BullMQ's Redis client is created with `maxRetriesPerRequest: null`, so a
 * command issued while Redis is unreachable waits forever instead of
 * rejecting. Unbounded, a Redis outage would hang every Meta webhook request
 * until Meta timed out. The durable row already exists by the time we
 * enqueue, so giving up quickly loses nothing: the recovery sweep enqueues it
 * later.
 */
export const WEBHOOK_ENQUEUE_TIMEOUT_MS = QUEUE_CALL_TIMEOUT_MS;

/**
 * BullMQ re-delivery attempts for one job. These cover *transport* failures
 * only — the worker could not get an answer from the API (API restarting,
 * callback timeout, database unreachable at claim time). They never own
 * business retry: a processing failure is recorded in PostgreSQL
 * (FAILED + next_attempt_at) and the callback still succeeds, so BullMQ does
 * not retry it. A re-delivered job can only do what the database claim
 * allows, so these cannot bypass backoff or the attempt budget.
 */
const DELIVERY_ATTEMPTS = 3;
const DELIVERY_BACKOFF_MS = 5_000;

/**
 * Deterministic per event. BullMQ ignores an add whose id is already
 * waiting, delayed or active, so ingest + a Meta retry + a sweep enqueueing
 * the same event collapse into one job. This is an optimisation only — the
 * database claim is what guarantees single processing.
 *
 * No ':' — BullMQ rejects custom ids containing ':' (see
 * assertValidCustomJobId).
 */
export function buildWebhookJobId(webhookEventId: string): string {
  return assertValidCustomJobId(`meta-webhook-event-${webhookEventId}`);
}

/**
 * BullMQ producer for webhook processing — apps/worker is the only consumer
 * (see apps/worker/src/webhook-queue.ts).
 *
 * Lives in WebhooksModule with its own connection rather than reusing
 * CampaignQueueService: CampaignsModule already imports WebhooksModule, so
 * the reverse dependency would be circular.
 */
@Injectable()
export class WebhookQueueService implements OnModuleDestroy {
  private readonly logger = new Logger(WebhookQueueService.name);
  private readonly connection: IORedis;
  private readonly queue: Queue<WebhookProcessingJobData>;

  public constructor(@Optional() @Inject(WEBHOOK_QUEUE_REDIS_URL) redisUrl?: string) {
    // BullMQ requires maxRetriesPerRequest: null (see CampaignQueueService).
    this.connection = new IORedis(redisUrl ?? loadEnv().REDIS_URL, { maxRetriesPerRequest: null });
    // Unhandled, an ioredis 'error' event terminates the process. Redis being
    // unreachable must degrade enqueueing, never kill the API.
    this.connection.on('error', (error: Error) => {
      this.logger.error(`Webhook queue Redis connection error: ${error.message}`);
    });
    this.queue = new Queue<WebhookProcessingJobData>(WEBHOOK_PROCESSING_QUEUE_NAME, {
      connection: this.connection,
      prefix: queuePrefixFromEnv(),
    });
    this.queue.on('error', (error: Error) => {
      this.logger.error(`Webhook queue error: ${error.message}`);
    });
  }

  /**
   * Schedules processing of one durable webhook event.
   *
   * Never throws, and returns within WEBHOOK_ENQUEUE_TIMEOUT_MS. Returns
   * false if the job could not be confirmed as enqueued; the caller must not
   * treat that as fatal — the event row is still in a recoverable state and
   * the recovery sweep will enqueue it. (A timed-out add may still land once
   * Redis reconnects; the deterministic job id and the database claim make
   * that harmless.)
   */
  public async enqueue(webhookEventId: string): Promise<boolean> {
    try {
      const jobId = buildWebhookJobId(webhookEventId);
      await withQueueTimeout(
        this.queue.add(
          WEBHOOK_PROCESSING_JOB,
          { webhookEventId },
          {
            jobId,
            attempts: DELIVERY_ATTEMPTS,
            backoff: { type: 'exponential', delay: DELIVERY_BACKOFF_MS },
            // Both removed so a finished job never blocks a later
            // re-enqueue of the same event id (a retry after backoff, a
            // stale-claim recovery, an operator requeue). Delivery failures
            // are logged by the worker and the event's durable state is
            // visible in PostgreSQL, so retaining the job adds nothing.
            removeOnComplete: true,
            removeOnFail: true,
          },
        ),
        WEBHOOK_ENQUEUE_TIMEOUT_MS,
      );
      return true;
    } catch (error) {
      this.logger.error(
        `Failed to enqueue webhook event ${webhookEventId}: ${error instanceof Error ? error.message : String(error)}. ` +
          'The event is stored durably; the recovery sweep will enqueue it.',
      );
      return false;
    }
  }

  /** Queue depth for the operator overview. Null if Redis cannot answer in time. */
  public async getQueueCounts(): Promise<{
    queue: string;
    waiting: number;
    active: number;
    delayed: number;
    failed: number;
  } | null> {
    try {
      const counts = await withQueueTimeout(
        this.queue.getJobCounts('waiting', 'active', 'delayed', 'failed'),
        WEBHOOK_ENQUEUE_TIMEOUT_MS,
      );
      return {
        queue: WEBHOOK_PROCESSING_QUEUE_NAME,
        waiting: counts.waiting ?? 0,
        active: counts.active ?? 0,
        delayed: counts.delayed ?? 0,
        failed: counts.failed ?? 0,
      };
    } catch (error) {
      this.logger.error(
        `Could not read counts for queue ${WEBHOOK_PROCESSING_QUEUE_NAME}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
  }

  public async onModuleDestroy(): Promise<void> {
    await this.queue.close();
    this.connection.disconnect();
  }
}
