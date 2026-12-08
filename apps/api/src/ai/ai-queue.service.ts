import { Inject, Injectable, Logger, OnModuleDestroy, Optional } from '@nestjs/common';
import { Queue } from 'bullmq';
import IORedis from 'ioredis';
import { queuePrefixFromEnv } from '@cloudvision/shared';
import { loadEnv } from '../env';
import { assertValidCustomJobId, QUEUE_CALL_TIMEOUT_MS, withQueueTimeout } from '../common/bullmq-jobs';

/** Must match apps/worker's AI_QUEUE_NAME exactly. */
export const AI_QUEUE_NAME = 'ai-response';
/** Must match apps/worker's AI_RESPONSE_JOB exactly. */
export const AI_RESPONSE_JOB = 'generate-ai-response';

/**
 * The whole job payload: which inbound message to answer. Never the message
 * text, the prompt or any credential — apps/api loads all of that itself.
 */
export interface AiResponseJobData {
  organizationId: string;
  companyId: string;
  messageId: string;
  attempt?: number;
}

export const AI_QUEUE_REDIS_URL = Symbol('AI_QUEUE_REDIS_URL');

/** Transport-level retries only; the generation's own retries live in the database. */
const TRANSPORT_ATTEMPTS = 3;
const TRANSPORT_BACKOFF_MS = 5_000;

/** Deterministic per (message, attempt), so duplicate enqueues collapse into one job. */
export function buildAiJobId(messageId: string, attempt: number): string {
  return assertValidCustomJobId(`ai-response_${messageId.toLowerCase()}_${attempt}`);
}

/**
 * Producer for AI responses — apps/worker is the only consumer.
 *
 * Its own queue and Redis connection so a slow provider can never delay
 * inbound Meta webhooks, campaign dispatch or automation steps.
 */
@Injectable()
export class AiQueueService implements OnModuleDestroy {
  private readonly logger = new Logger(AiQueueService.name);
  private readonly connection: IORedis;
  private readonly queue: Queue<AiResponseJobData>;

  public constructor(@Optional() @Inject(AI_QUEUE_REDIS_URL) redisUrl?: string) {
    this.connection = new IORedis(redisUrl ?? loadEnv().REDIS_URL, { maxRetriesPerRequest: null });
    this.connection.on('error', (error: Error) => {
      this.logger.error(`AI queue Redis connection error: ${error.message}`);
    });
    this.queue = new Queue<AiResponseJobData>(AI_QUEUE_NAME, {
      connection: this.connection,
      prefix: queuePrefixFromEnv(),
    });
    this.queue.on('error', (error: Error) => {
      this.logger.error(`AI queue error: ${error.message}`);
    });
  }

  /**
   * Never throws; returns false when the job could not be confirmed. The
   * inbound message is already durable, so a lost enqueue costs one AI reply,
   * never the message itself.
   */
  public async enqueue(
    data: AiResponseJobData,
    options: { delayMs?: number } = {},
  ): Promise<boolean> {
    const attempt = data.attempt ?? 1;
    try {
      await withQueueTimeout(
        this.queue.add(
          AI_RESPONSE_JOB,
          { ...data, attempt },
          {
            jobId: buildAiJobId(data.messageId, attempt),
            delay: options.delayMs && options.delayMs > 0 ? options.delayMs : undefined,
            attempts: TRANSPORT_ATTEMPTS,
            backoff: { type: 'exponential', delay: TRANSPORT_BACKOFF_MS },
            removeOnComplete: true,
            removeOnFail: true,
          },
        ),
        QUEUE_CALL_TIMEOUT_MS,
      );
      return true;
    } catch (error) {
      this.logger.error(
        `Failed to enqueue AI response for message ${data.messageId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return false;
    }
  }

  public async getQueueCounts() {
    try {
      const counts = await withQueueTimeout(
        this.queue.getJobCounts('waiting', 'active', 'delayed', 'failed'),
        QUEUE_CALL_TIMEOUT_MS,
      );
      return {
        queue: AI_QUEUE_NAME,
        waiting: counts.waiting ?? 0,
        active: counts.active ?? 0,
        delayed: counts.delayed ?? 0,
        failed: counts.failed ?? 0,
      };
    } catch {
      return null;
    }
  }

  public async onModuleDestroy(): Promise<void> {
    await this.queue.close();
    this.connection.disconnect();
  }
}
