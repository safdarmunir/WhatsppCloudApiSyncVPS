import type { AddressInfo } from 'node:net';
import type { INestApplication } from '@nestjs/common';
import { Queue, Worker, type Job } from 'bullmq';
import request from 'supertest';
import { digestWebhookPayload, queuePrefixFromEnv } from '@cloudvision/shared';
import {
  buildWebhookJobId,
  WEBHOOK_PROCESSING_JOB,
  WEBHOOK_PROCESSING_QUEUE_NAME,
  type WebhookProcessingJobData,
} from '../src/webhooks/webhook-queue.service';
import { PrismaService } from '../src/prisma/prisma.service';
// The real consumer code apps/worker runs in production — imported, not
// re-implemented, so these tests exercise the actual job contract.
import { processWebhookEventJob } from '../../worker/src/webhook-queue';
import { callApi } from '../../worker/src/api-client';

let queue: Queue<WebhookProcessingJobData> | undefined;

function redisConnection() {
  // A plain options object: BullMQ opens (and closes) its own clients.
  const url = new URL(process.env.REDIS_URL ?? 'redis://127.0.0.1:6379');
  return { host: url.hostname, port: Number(url.port || 6379), maxRetriesPerRequest: null };
}

/** Read/repair handle on the real `meta-webhook-processing` queue in the test Redis. */
export function webhookQueue(): Queue<WebhookProcessingJobData> {
  queue ??= new Queue<WebhookProcessingJobData>(WEBHOOK_PROCESSING_QUEUE_NAME, {
    connection: redisConnection(),
    prefix: queuePrefixFromEnv(),
  });
  return queue;
}

export async function closeWebhookQueue(): Promise<void> {
  await queue?.close();
  queue = undefined;
}

export function getQueuedJob(webhookEventId: string) {
  return webhookQueue().getJob(buildWebhookJobId(webhookEventId));
}

/** Adds a job for the event under an arbitrary id, bypassing job-id deduplication. */
export function addUndedupedJob(webhookEventId: string, jobId: string) {
  return webhookQueue().add(WEBHOOK_PROCESSING_JOB, { webhookEventId }, { jobId, removeOnComplete: true, removeOnFail: true });
}

export async function eventIdForBody(app: INestApplication, rawBody: string): Promise<string | null> {
  const event = await app.get(PrismaService).metaWebhookEvent.findUnique({
    where: { eventDigest: digestWebhookPayload(rawBody) },
    select: { id: true },
  });
  return event?.id ?? null;
}

/** Calls the worker-only execution endpoint exactly as apps/worker does. */
export async function callProcessEndpoint(app: INestApplication, webhookEventId: string): Promise<string> {
  const res = await request(app.getHttpServer())
    .post(`/internal/webhooks/events/${webhookEventId}/process`)
    .set('authorization', `Bearer ${process.env.INTERNAL_WORKER_SECRET}`);
  if (res.status !== 200) throw new Error(`process endpoint returned ${res.status}: ${JSON.stringify(res.body)}`);
  return res.body.outcome as string;
}

/**
 * Stands in for apps/worker without running one: takes the queued job for
 * each event off the real queue and delivers it to the execution endpoint.
 * Returns the outcome per event, or `not-queued` when no job was waiting —
 * which is itself an assertion that ingest/sweep did (or did not) enqueue.
 */
export async function deliverQueuedJobs(
  app: INestApplication,
  webhookEventIds: string[],
): Promise<Record<string, string>> {
  const outcomes: Record<string, string> = {};
  for (const id of webhookEventIds) {
    const job = await getQueuedJob(id);
    if (!job) {
      outcomes[id] = 'not-queued';
      continue;
    }
    await job.remove();
    outcomes[id] = await callProcessEndpoint(app, id);
  }
  return outcomes;
}

/** Delivers the job (if any) for the event stored under this raw body. */
export async function deliverQueuedJobForBody(app: INestApplication, rawBody: string): Promise<string> {
  const id = await eventIdForBody(app, rawBody);
  if (!id) return 'no-event';
  return (await deliverQueuedJobs(app, [id]))[id]!;
}

export interface RunningWebhookWorker {
  worker: Worker<WebhookProcessingJobData>;
  /** Every completed job, in completion order. */
  completed: Array<{ jobId: string; webhookEventId: string; outcome: string | null }>;
  /** Every job that failed delivery (BullMQ-level failure). */
  failed: Array<{ jobId: string; error: string }>;
  close: (force?: boolean) => Promise<void>;
}

/** Makes the Nest test app reachable over real HTTP, as apps/worker needs. */
export async function listen(app: INestApplication): Promise<string> {
  const server = app.getHttpServer();
  if (!server.listening) await app.listen(0, '127.0.0.1');
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/**
 * A real BullMQ consumer on the real queue, running apps/worker's own
 * processor and API client against the test app over HTTP.
 */
export async function startWebhookWorker(
  app: INestApplication,
  options: { concurrency?: number } = {},
): Promise<RunningWebhookWorker> {
  const baseUrl = await listen(app);
  const completed: RunningWebhookWorker['completed'] = [];
  const failed: RunningWebhookWorker['failed'] = [];
  const worker = new Worker<WebhookProcessingJobData>(
    WEBHOOK_PROCESSING_QUEUE_NAME,
    (job: Job<WebhookProcessingJobData>) =>
      processWebhookEventJob(job, (path, body) =>
        callApi(baseUrl, process.env.INTERNAL_WORKER_SECRET!, path, body),
      ),
    { connection: redisConnection(), concurrency: options.concurrency ?? 5, prefix: queuePrefixFromEnv() },
  );
  worker.on('completed', (job, result: { webhookEventId: string; outcome: string | null }) => {
    completed.push({ jobId: String(job.id), webhookEventId: result.webhookEventId, outcome: result.outcome });
  });
  worker.on('failed', (job, error) => {
    failed.push({ jobId: String(job?.id), error: error.message });
  });
  worker.on('error', () => {
    // Surfaced through assertions, not the console.
  });
  await worker.waitUntilReady();
  return { worker, completed, failed, close: (force = false) => worker.close(force) };
}
