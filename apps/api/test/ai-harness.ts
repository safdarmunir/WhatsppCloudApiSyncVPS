import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { Queue, type Job } from 'bullmq';
import request from 'supertest';
import { queuePrefixFromEnv } from '@cloudvision/shared';
import { AI_QUEUE_NAME, type AiResponseJobData } from '../src/ai/ai-queue.service';
import { AiProviderFactory } from '../src/ai/ai-provider.factory';
import type { LocalMockAiProvider } from '../src/ai/providers/local-mock.provider';
// The real consumer apps/worker runs in production.
import { processAiResponseJob } from '../../worker/src/ai-queue';
import { callApi } from '../../worker/src/api-client';
import { listen } from './webhook-queue-harness';

function redisConnection() {
  const url = new URL(process.env.REDIS_URL ?? 'redis://127.0.0.1:6379');
  return { host: url.hostname, port: Number(url.port || 6379), maxRetriesPerRequest: null };
}

let queue: Queue<AiResponseJobData> | undefined;

/** Read/repair handle on the real `ai-response` queue in the test Redis. */
export function aiQueue(): Queue<AiResponseJobData> {
  queue ??= new Queue<AiResponseJobData>(AI_QUEUE_NAME, {
    connection: redisConnection(),
    prefix: queuePrefixFromEnv(),
  });
  return queue;
}

export async function closeAiQueue(): Promise<void> {
  await queue?.close();
  queue = undefined;
}

/** Every queued AI job for one message (delayed jobs included). */
export async function queuedAiJobs(messageId?: string): Promise<Array<Job<AiResponseJobData>>> {
  const jobs = await aiQueue().getJobs(['waiting', 'delayed', 'prioritized', 'paused'], 0, 200);
  return messageId ? jobs.filter((job) => job.data?.messageId === messageId) : jobs;
}

/** Calls the worker-only execution endpoint exactly as apps/worker does. */
export async function callRespondEndpoint(
  app: INestApplication,
  data: AiResponseJobData,
): Promise<{ outcome: string; generationId: string | null; errorCode?: string | null }> {
  const res = await request(app.getHttpServer())
    .post('/internal/ai/respond')
    .set('authorization', `Bearer ${process.env.INTERNAL_WORKER_SECRET}`)
    .send(data);
  if (res.status !== 200) throw new Error(`respond endpoint returned ${res.status}: ${JSON.stringify(res.body)}`);
  return res.body;
}

/**
 * Stands in for apps/worker without running one: takes this message's queued
 * job off the real queue and delivers it to the execution endpoint. Returns
 * `not-queued` when nothing was waiting, which is itself an assertion that
 * inbound processing did (or did not) enqueue.
 */
export async function deliverAiJob(app: INestApplication, messageId: string): Promise<string> {
  const jobs = await queuedAiJobs(messageId);
  const job = jobs[0];
  if (!job) return 'not-queued';
  await job.remove();
  const result = await callRespondEndpoint(app, job.data);
  return result.outcome;
}

/** Runs apps/worker's own processor against the test app over HTTP. */
export async function runAiJobThroughWorker(app: INestApplication, messageId: string): Promise<string> {
  const jobs = await queuedAiJobs(messageId);
  const job = jobs[0];
  if (!job) return 'not-queued';
  await job.remove();
  const baseUrl = await listen(app);
  const result = await processAiResponseJob({ id: String(job.id), data: job.data }, (path, body) =>
    callApi(baseUrl, process.env.INTERNAL_WORKER_SECRET!, path, body),
  );
  return result.outcome ?? 'unknown';
}

/** The deterministic provider the app will actually use, ready to be scripted. */
export function aiMock(app: INestApplication, provider: 'OPENAI' | 'ANTHROPIC' | 'GEMINI' | 'OLLAMA' = 'OPENAI'): LocalMockAiProvider {
  return app.get(AiProviderFactory).mockFor(provider);
}

/** The key that selects the local mock. Never a real credential. */
export { LOCAL_MOCK_API_KEY } from '../src/ai/providers/local-mock.provider';

export function newWaId(): string {
  return `1555${randomUUID().replace(/\D/g, '').padEnd(9, '4').slice(0, 9)}`;
}
