import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';
import { Queue } from 'bullmq';
import IORedis from 'ioredis';
import { queuePrefixFromEnv } from '@cloudvision/shared';
import { loadEnv } from '../env';
import { assertValidCustomJobId, QUEUE_CALL_TIMEOUT_MS, withQueueTimeout } from '../common/bullmq-jobs';

/** Must match apps/worker's AUTOMATION_QUEUE_NAME exactly. */
export const AUTOMATION_QUEUE_NAME = 'automation-step';
/** Must match apps/worker's AUTOMATION_STEP_JOB exactly. */
export const AUTOMATION_STEP_JOB = 'run-automation-step';

/** Must match apps/worker's MAINTENANCE_QUEUE_NAME / AUTOMATION_SWEEP_JOB. */
const MAINTENANCE_QUEUE_NAME = 'platform-maintenance';
export const AUTOMATION_SWEEP_JOB = 'automation-run-sweep';
const SWEEP_INTERVAL_MS = 60_000;

/**
 * The whole job payload: which run to advance, and which node the enqueuer
 * believed it was on. The node id is advisory only — the engine re-reads the
 * run's own `currentNodeId` under its claim, so a stale job can never execute
 * the wrong step.
 */
export interface AutomationStepJobData {
  runId: string;
  nodeId: string;
}

export const AUTOMATION_QUEUE_REDIS_URL = Symbol('AUTOMATION_QUEUE_REDIS_URL');

/**
 * BullMQ re-delivery covers transport failures only (the worker could not
 * reach the API). A step's own failure is recorded in PostgreSQL with its
 * retry schedule, and the callback still succeeds.
 */
const TRANSPORT_ATTEMPTS = 3;
const TRANSPORT_BACKOFF_MS = 5_000;

/**
 * Deterministic per (run, node, attempt): enqueueing the same step twice
 * collapses into one BullMQ job, which is the first of the three layers that
 * stop a duplicate send (the others are the run claim and the
 * AutomationStepRun row itself).
 *
 * `attempt` is part of the id so a *scheduled retry* of the same node is a
 * new job rather than a silently-dropped duplicate of the finished one.
 */
export function buildAutomationStepJobId(runId: string, nodeId: string, attempt: number): string {
  return assertValidCustomJobId(`automation-step_${runId.toLowerCase()}_${nodeId}_${attempt}`);
}

/** Producer for automation steps — apps/worker is the only consumer. */
@Injectable()
export class AutomationQueueService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AutomationQueueService.name);
  private readonly connection: IORedis;
  private readonly queue: Queue<AutomationStepJobData>;
  private readonly maintenanceQueue: Queue;

  public constructor(@Optional() @Inject(AUTOMATION_QUEUE_REDIS_URL) redisUrl?: string) {
    this.connection = new IORedis(redisUrl ?? loadEnv().REDIS_URL, { maxRetriesPerRequest: null });
    this.connection.on('error', (error: Error) => {
      this.logger.error(`Automation queue Redis connection error: ${error.message}`);
    });
    this.queue = new Queue<AutomationStepJobData>(AUTOMATION_QUEUE_NAME, {
      connection: this.connection,
      prefix: queuePrefixFromEnv(),
    });
    this.queue.on('error', (error: Error) => {
      this.logger.error(`Automation queue error: ${error.message}`);
    });
    this.maintenanceQueue = new Queue(MAINTENANCE_QUEUE_NAME, {
      connection: this.connection,
      prefix: queuePrefixFromEnv(),
    });
    this.maintenanceQueue.on('error', (error: Error) => {
      this.logger.error(`Maintenance queue error: ${error.message}`);
    });
  }

  /**
   * Never throws; returns false when the job could not be confirmed. The run
   * is already durable in PostgreSQL, so the recovery sweep enqueues it later
   * — which is also what makes a DELAY survive a Redis flush or restart.
   */
  public async enqueue(
    runId: string,
    nodeId: string,
    options: { attempt?: number; delayMs?: number } = {},
  ): Promise<boolean> {
    const attempt = options.attempt ?? 1;
    try {
      await withQueueTimeout(
        this.queue.add(
          AUTOMATION_STEP_JOB,
          { runId, nodeId },
          {
            jobId: buildAutomationStepJobId(runId, nodeId, attempt),
            delay: options.delayMs && options.delayMs > 0 ? options.delayMs : undefined,
            attempts: TRANSPORT_ATTEMPTS,
            backoff: { type: 'exponential', delay: TRANSPORT_BACKOFF_MS },
            // Removed on completion so the same (run, node, attempt) can be
            // re-enqueued by the sweep if its outcome was never recorded.
            removeOnComplete: true,
            removeOnFail: true,
          },
        ),
        QUEUE_CALL_TIMEOUT_MS,
      );
      return true;
    } catch (error) {
      this.logger.error(
        `Failed to enqueue automation step ${nodeId} of run ${runId}: ${error instanceof Error ? error.message : String(error)}. ` +
          'The run is stored durably; the recovery sweep will enqueue it.',
      );
      return false;
    }
  }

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
        QUEUE_CALL_TIMEOUT_MS,
      );
      return {
        queue: AUTOMATION_QUEUE_NAME,
        waiting: counts.waiting ?? 0,
        active: counts.active ?? 0,
        delayed: counts.delayed ?? 0,
        failed: counts.failed ?? 0,
      };
    } catch {
      return null;
    }
  }

  /**
   * Registers the recovery sweep (due delays, crashed claims) as a repeatable
   * job on the shared maintenance queue. Keyed by name + interval, so
   * re-registering on every boot never duplicates it.
   */
  public async onModuleInit(): Promise<void> {
    // As with the other queue producers: the integration suite never runs the
    // maintenance worker, so no scheduler keys are written under test.
    if (loadEnv().NODE_ENV === 'test') return;
    try {
      await withQueueTimeout(
        this.maintenanceQueue.add(
          AUTOMATION_SWEEP_JOB,
          {},
          { repeat: { every: SWEEP_INTERVAL_MS }, removeOnComplete: true, removeOnFail: 50 },
        ),
        QUEUE_CALL_TIMEOUT_MS,
      );
    } catch (error) {
      this.logger.error(
        `Failed to register repeatable job ${AUTOMATION_SWEEP_JOB}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  public async onModuleDestroy(): Promise<void> {
    await this.queue.close();
    await this.maintenanceQueue.close();
    this.connection.disconnect();
  }
}
