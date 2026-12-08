import path from 'node:path';
import { config as loadDotenv } from 'dotenv';
import { Worker } from 'bullmq';
import { resolveQueuePrefix } from '@cloudvision/shared';
import { loadEnv } from './env';
import { createRedisConnection, MAINTENANCE_QUEUE_NAME } from './maintenance-queue';
import { Queue } from 'bullmq';
import {
  CAMPAIGN_QUEUE_NAME,
  CAMPAIGN_SWEEP_JOB,
  processCampaignTick,
  WEBHOOK_REPLAY_JOB,
  type CampaignTickJobData,
} from './campaign-queue';
import { startHealthServer } from './health-server';
import { WorkerLogger } from './logger';
import { callApi } from './api-client';
import {
  processWebhookEventJob,
  WEBHOOK_PROCESSING_QUEUE_NAME,
  type WebhookProcessingJobData,
} from './webhook-queue';
import {
  OUTBOUND_WEBHOOK_QUEUE_NAME,
  OUTBOUND_WEBHOOK_SWEEP_JOB,
  processOutboundWebhookJob,
  type OutboundWebhookJobData,
} from './outbound-webhook-queue';
import {
  AUTOMATION_QUEUE_NAME,
  AUTOMATION_SWEEP_JOB,
  processAutomationStepJob,
  type AutomationStepJobData,
} from './automation-queue';
import { AI_QUEUE_NAME, processAiResponseJob, type AiResponseJobData } from './ai-queue';

// Docker Compose injects real environment variables directly and never
// ships a .env file into the image, so this is a no-op there. For host-run
// dev (`npm run dev:worker`) it loads the repo-root .env before validation.
loadDotenv({ path: path.resolve(__dirname, '../../../.env') });

/**
 * Reconciliation sweeps. Both are idempotent, safe to run concurrently on
 * several workers, and cheap when there is nothing to do.
 */
async function processMaintenance(
  job: { name: string; id?: string },
  apiInternalUrl: string,
  secret: string,
): Promise<void> {
  switch (job.name) {
    case CAMPAIGN_SWEEP_JOB:
      await callApi(apiInternalUrl, secret, '/internal/campaigns/sweep');
      return;
    case WEBHOOK_REPLAY_JOB:
      await callApi(apiInternalUrl, secret, '/internal/campaigns/webhooks/replay');
      return;
    case OUTBOUND_WEBHOOK_SWEEP_JOB:
      await callApi(apiInternalUrl, secret, '/internal/outbound-webhooks/sweep');
      return;
    case AUTOMATION_SWEEP_JOB:
      await callApi(apiInternalUrl, secret, '/internal/automations/sweep');
      return;
    default:
      // Unknown job name: log and succeed. Failing would retry forever on a
      // job this build simply does not know about (e.g. left over from an
      // older deploy). console.warn is allowed by the lint config (only
      // console.log is restricted), so no disable directive is needed here.
      console.warn(
        `[worker] ignoring unknown maintenance job "${job.name}" (${job.id ?? 'no id'}).`,
      );
  }
}

async function bootstrap(): Promise<void> {
  const env = loadEnv();
  const log = new WorkerLogger(env.LOG_LEVEL, env.LOG_FORMAT === 'json');
  // Every queue this process touches shares one prefix, so it consumes
  // exactly the keyspace apps/api enqueues into and nothing else.
  const queuePrefix = resolveQueuePrefix(env.REDIS_QUEUE_PREFIX);
  const startedAt = Date.now();
  // Liveness signal for the health endpoint: "is this worker actually getting
  // through jobs?", which a bare process check cannot answer.
  let lastJobCompletedAt: number | null = null;
  let lastJobFailedAt: number | null = null;
  const maintenanceConnection = createRedisConnection();
  const campaignConnection = createRedisConnection();
  const webhookConnection = createRedisConnection();
  const outboundWebhookConnection = createRedisConnection();
  const automationConnection = createRedisConnection();
  const aiConnection = createRedisConnection();

  // An ioredis client emits 'error' asynchronously. With no listener Node
  // treats it as an unhandled 'error' event and terminates the process — so
  // a momentary Redis blip used to kill the worker outright. Logged and
  // tolerated instead; ioredis reconnects on its own.
  for (const [label, connection] of [
    ['maintenance', maintenanceConnection],
    ['campaign', campaignConnection],
    ['webhook', webhookConnection],
    ['outbound-webhook', outboundWebhookConnection],
    ['automation', automationConnection],
    ['ai', aiConnection],
  ] as const) {
    connection.on('error', (error: Error) => {
      log.event('error', 'worker.redis_error', { connection: label, error: error.message });
    });
  }

  const maintenanceWorker = new Worker(
    MAINTENANCE_QUEUE_NAME,
    (job) => processMaintenance(job, env.API_INTERNAL_URL, env.INTERNAL_WORKER_SECRET),
    { connection: maintenanceConnection, concurrency: 1, prefix: queuePrefix },
  );

  const campaignWorker = new Worker<CampaignTickJobData>(
    CAMPAIGN_QUEUE_NAME,
    (job) =>
      processCampaignTick(job, (apiPath, body) =>
        callApi(env.API_INTERNAL_URL, env.INTERNAL_WORKER_SECRET, apiPath, body),
      ),
    { connection: campaignConnection, concurrency: env.WORKER_CONCURRENCY, prefix: queuePrefix },
  );

  // The single execution authority for Meta webhook business logic: every
  // stored event is processed by a job on this queue (enqueued by ingest, by
  // the recovery sweep, or by an operator requeue). Its own connection and
  // concurrency so a campaign backlog can never delay inbound messages.
  const webhookWorker = new Worker<WebhookProcessingJobData>(
    WEBHOOK_PROCESSING_QUEUE_NAME,
    (job) =>
      processWebhookEventJob(job, (apiPath, body) =>
        callApi(env.API_INTERNAL_URL, env.INTERNAL_WORKER_SECRET, apiPath, body),
      ),
    {
      connection: webhookConnection,
      concurrency: env.WEBHOOK_WORKER_CONCURRENCY,
      prefix: queuePrefix,
    },
  );

  // Outbound tenant webhooks (e.g. n8n). Its own connection and concurrency:
  // a slow or failing customer endpoint must never hold up inbound messages
  // or campaign ticks.
  const outboundWebhookWorker = new Worker<OutboundWebhookJobData>(
    OUTBOUND_WEBHOOK_QUEUE_NAME,
    (job) =>
      processOutboundWebhookJob(job, (apiPath, body) =>
        callApi(env.API_INTERNAL_URL, env.INTERNAL_WORKER_SECRET, apiPath, body),
      ),
    {
      connection: outboundWebhookConnection,
      concurrency: env.OUTBOUND_WEBHOOK_WORKER_CONCURRENCY,
      prefix: queuePrefix,
    },
  );

  // Automation steps. Its own connection and concurrency: a long chain of
  // automation steps (or a slow webhook node) must never delay inbound
  // messages or campaign ticks.
  const automationWorker = new Worker<AutomationStepJobData>(
    AUTOMATION_QUEUE_NAME,
    (job) =>
      processAutomationStepJob(job, (apiPath, body) =>
        callApi(env.API_INTERNAL_URL, env.INTERNAL_WORKER_SECRET, apiPath, body),
      ),
    {
      connection: automationConnection,
      concurrency: env.AUTOMATION_WORKER_CONCURRENCY,
      prefix: queuePrefix,
    },
  );

  // AI responses. Its own connection and concurrency, deliberately smaller:
  // a provider call is slow and rate-limited, and must never hold up inbound
  // messages, campaigns or automation steps.
  const aiWorker = new Worker<AiResponseJobData>(
    AI_QUEUE_NAME,
    (job) =>
      processAiResponseJob(job, (apiPath, body) =>
        callApi(env.API_INTERNAL_URL, env.INTERNAL_WORKER_SECRET, apiPath, body),
      ),
    { connection: aiConnection, concurrency: env.AI_WORKER_CONCURRENCY, prefix: queuePrefix },
  );

  for (const [label, worker] of [
    ['maintenance', maintenanceWorker],
    ['campaign', campaignWorker],
    ['webhook', webhookWorker],
    ['outbound-webhook', outboundWebhookWorker],
    ['automation', automationWorker],
    ['ai', aiWorker],
  ] as const) {
    worker.on('ready', () => {
      log.event('log', 'worker.ready', { queue: label });
    });
    worker.on('completed', (job) => {
      lastJobCompletedAt = Date.now();
      log.event('log', 'worker.job_completed', {
        queue: label,
        jobId: String(job?.id ?? 'unknown'),
        jobName: job?.name,
        campaignId: (job?.data as { campaignId?: string } | undefined)?.campaignId,
        webhookEventId: (job?.data as { webhookEventId?: string } | undefined)?.webhookEventId,
        deliveryId: (job?.data as { deliveryId?: string } | undefined)?.deliveryId,
        runId: (job?.data as { runId?: string } | undefined)?.runId,
        messageId: (job?.data as { messageId?: string } | undefined)?.messageId,
        outcome: (job?.returnvalue as { outcome?: string } | undefined)?.outcome,
        durationMs:
          job?.finishedOn && job?.processedOn ? job.finishedOn - job.processedOn : undefined,
      });
    });
    worker.on('failed', (job, err) => {
      lastJobFailedAt = Date.now();
      log.event('error', 'worker.job_failed', {
        queue: label,
        jobId: String(job?.id ?? 'unknown'),
        jobName: job?.name,
        campaignId: (job?.data as { campaignId?: string } | undefined)?.campaignId,
        webhookEventId: (job?.data as { webhookEventId?: string } | undefined)?.webhookEventId,
        deliveryId: (job?.data as { deliveryId?: string } | undefined)?.deliveryId,
        runId: (job?.data as { runId?: string } | undefined)?.runId,
        attemptsMade: job?.attemptsMade,
        maxAttempts: job?.opts?.attempts ?? 1,
        // Already a safe, caller-authored message (see callApi) — never a stack.
        error: err.message,
      });
    });
    // Worker-level errors (Redis command failures, lock renewal problems)
    // are emitted here. Unhandled, they would crash the process.
    worker.on('error', (err) => {
      log.event('error', 'worker.error', { queue: label, error: err.message });
    });
    // A stalled job is one whose lock expired while "active" — typically a
    // crashed worker. BullMQ requeues it automatically; campaign ticks are
    // idempotent, so a requeued tick re-claims only what is still unsent, and
    // a requeued webhook job can only process an event the database claim
    // still allows.
    worker.on('stalled', (jobId) => {
      log.event('warn', 'worker.job_stalled', { queue: label, jobId: String(jobId) });
    });
  }

  // --- health surface -----------------------------------------------------
  // Read-only Queue handles used purely to answer readiness checks; they add
  // no consumers and never process a job.
  const healthConnection = createRedisConnection();
  healthConnection.on('error', (error: Error) => {
    log.event('error', 'worker.redis_error', { connection: 'health', error: error.message });
  });
  const campaignQueueHandle = new Queue(CAMPAIGN_QUEUE_NAME, {
    connection: healthConnection,
    prefix: queuePrefix,
  });
  const maintenanceQueueHandle = new Queue(MAINTENANCE_QUEUE_NAME, {
    connection: healthConnection,
    prefix: queuePrefix,
  });
  const webhookQueueHandle = new Queue(WEBHOOK_PROCESSING_QUEUE_NAME, {
    connection: healthConnection,
    prefix: queuePrefix,
  });
  const outboundWebhookQueueHandle = new Queue(OUTBOUND_WEBHOOK_QUEUE_NAME, {
    connection: healthConnection,
    prefix: queuePrefix,
  });
  const automationQueueHandle = new Queue(AUTOMATION_QUEUE_NAME, {
    connection: healthConnection,
    prefix: queuePrefix,
  });
  const aiQueueHandle = new Queue(AI_QUEUE_NAME, { connection: healthConnection, prefix: queuePrefix });

  const healthServer = startHealthServer(env.WORKER_HEALTH_PORT, {
    connections: [
      { label: 'campaign', client: campaignConnection },
      { label: 'maintenance', client: maintenanceConnection },
      { label: 'webhook', client: webhookConnection },
      { label: 'outbound-webhook', client: outboundWebhookConnection },
      { label: 'automation', client: automationConnection },
      { label: 'ai', client: aiConnection },
    ],
    queues: [
      { label: CAMPAIGN_QUEUE_NAME, queue: campaignQueueHandle },
      { label: MAINTENANCE_QUEUE_NAME, queue: maintenanceQueueHandle },
      { label: WEBHOOK_PROCESSING_QUEUE_NAME, queue: webhookQueueHandle },
      { label: OUTBOUND_WEBHOOK_QUEUE_NAME, queue: outboundWebhookQueueHandle },
      { label: AUTOMATION_QUEUE_NAME, queue: automationQueueHandle },
      { label: AI_QUEUE_NAME, queue: aiQueueHandle },
    ],
    lastJobCompletedAt: () => lastJobCompletedAt,
    lastJobFailedAt: () => lastJobFailedAt,
    startedAt,
  });
  log.event('log', 'worker.health_listening', { port: env.WORKER_HEALTH_PORT });

  const shutdown = async (): Promise<void> => {
    log.event('log', 'worker.shutdown');
    // close() stops taking new jobs and waits for in-flight ones to finish,
    // so a tick is never cut off mid-batch and a webhook callback already
    // running completes and records its outcome. A job that is still waiting
    // stays in Redis for the next worker; if the process is killed before
    // close() returns, the job stalls and BullMQ re-delivers it, and any
    // claim it took expires into the recovery sweep.
    healthServer.close();
    await Promise.all([
      maintenanceWorker.close(),
      campaignWorker.close(),
      webhookWorker.close(),
      outboundWebhookWorker.close(),
      automationWorker.close(),
      aiWorker.close(),
    ]);
    await Promise.all([
      campaignQueueHandle.close(),
      maintenanceQueueHandle.close(),
      webhookQueueHandle.close(),
      outboundWebhookQueueHandle.close(),
      automationQueueHandle.close(),
      aiQueueHandle.close(),
    ]);
    maintenanceConnection.disconnect();
    campaignConnection.disconnect();
    webhookConnection.disconnect();
    outboundWebhookConnection.disconnect();
    automationConnection.disconnect();
    aiConnection.disconnect();
    healthConnection.disconnect();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

bootstrap().catch((error: unknown) => {
  console.error('Failed to start worker:', error);
  process.exit(1);
});
