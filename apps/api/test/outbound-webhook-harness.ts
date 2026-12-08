import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { INestApplication } from '@nestjs/common';
import { Queue, Worker, type Job } from 'bullmq';
import { queuePrefixFromEnv } from '@cloudvision/shared';
import {
  OUTBOUND_WEBHOOK_QUEUE_NAME,
  type OutboundWebhookJobData,
} from '../src/outbound-webhooks/outbound-webhook-queue.service';
// The real consumer apps/worker runs in production.
import { processOutboundWebhookJob } from '../../worker/src/outbound-webhook-queue';
import { callApi } from '../../worker/src/api-client';
import { listen } from './webhook-queue-harness';

function redisConnection() {
  const url = new URL(process.env.REDIS_URL ?? 'redis://127.0.0.1:6379');
  return { host: url.hostname, port: Number(url.port || 6379), maxRetriesPerRequest: null };
}

let queue: Queue<OutboundWebhookJobData> | undefined;

export function outboundWebhookQueue(): Queue<OutboundWebhookJobData> {
  queue ??= new Queue<OutboundWebhookJobData>(OUTBOUND_WEBHOOK_QUEUE_NAME, {
    connection: redisConnection(),
    prefix: queuePrefixFromEnv(),
  });
  return queue;
}

export async function closeOutboundWebhookQueue(): Promise<void> {
  await queue?.close();
  queue = undefined;
}

export interface ReceivedWebhook {
  path: string;
  headers: http.IncomingHttpHeaders;
  rawBody: string;
  receivedAt: number;
}

export interface ScriptedResponse {
  status?: number;
  body?: string;
  headers?: Record<string, string>;
  delayMs?: number;
}

/**
 * A real HTTP endpoint standing in for n8n. Responses are scripted per path;
 * every request is recorded with its exact raw body.
 */
export class WebhookReceiver {
  public readonly received: ReceivedWebhook[] = [];
  private readonly scripts = new Map<string, ScriptedResponse[]>();
  private server?: http.Server;
  public port = 0;

  public async start(): Promise<void> {
    this.server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const path = (req.url ?? '/').split('?')[0]!;
        this.received.push({ path, headers: req.headers, rawBody: Buffer.concat(chunks).toString('utf8'), receivedAt: Date.now() });
        const queued = this.scripts.get(path);
        const script = (queued && queued.length > 1 ? queued.shift() : queued?.[0]) ?? {};
        const reply = () => {
          if (res.destroyed) return;
          res.writeHead(script.status ?? 200, { 'content-type': 'text/plain', ...(script.headers ?? {}) });
          res.end(script.body ?? 'ok');
        };
        if (script.delayMs) setTimeout(reply, script.delayMs).unref();
        else reply();
      });
    });
    await new Promise<void>((resolve) => this.server!.listen(0, '127.0.0.1', resolve));
    this.port = (this.server.address() as AddressInfo).port;
  }

  /** Responses for a path, used in order; the last one repeats. */
  public script(path: string, ...responses: ScriptedResponse[]): void {
    this.scripts.set(path, responses);
  }

  public url(path: string): string {
    return `http://127.0.0.1:${this.port}${path}`;
  }

  public at(path: string): ReceivedWebhook[] {
    return this.received.filter((entry) => entry.path === path);
  }

  public async stop(): Promise<void> {
    this.server?.closeAllConnections();
    await new Promise<void>((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
  }
}

export interface RunningOutboundWorker {
  completed: Array<{ jobId: string; deliveryId: string; outcome: string | null }>;
  failed: Array<{ jobId: string; error: string }>;
  close: () => Promise<void>;
}

/** A real BullMQ consumer running apps/worker's processor against the test app over HTTP. */
export async function startOutboundWebhookWorker(
  app: INestApplication,
  options: { concurrency?: number } = {},
): Promise<RunningOutboundWorker> {
  const baseUrl = await listen(app);
  const completed: RunningOutboundWorker['completed'] = [];
  const failed: RunningOutboundWorker['failed'] = [];
  const worker = new Worker<OutboundWebhookJobData>(
    OUTBOUND_WEBHOOK_QUEUE_NAME,
    (job: Job<OutboundWebhookJobData>) =>
      processOutboundWebhookJob(job, (path, body) => callApi(baseUrl, process.env.INTERNAL_WORKER_SECRET!, path, body)),
    { connection: redisConnection(), concurrency: options.concurrency ?? 5, prefix: queuePrefixFromEnv() },
  );
  worker.on('completed', (job, result: { deliveryId: string; outcome: string | null }) => {
    completed.push({ jobId: String(job.id), deliveryId: result.deliveryId, outcome: result.outcome });
  });
  worker.on('failed', (job, error) => failed.push({ jobId: String(job?.id), error: error.message }));
  worker.on('error', () => {});
  await worker.waitUntilReady();
  return { completed, failed, close: () => worker.close() };
}
