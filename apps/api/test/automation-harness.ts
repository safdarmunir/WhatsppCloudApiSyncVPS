import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { Queue, Worker, type Job } from 'bullmq';
import request from 'supertest';
import { queuePrefixFromEnv, type AutomationGraph } from '@cloudvision/shared';
import { AUTOMATION_QUEUE_NAME, type AutomationStepJobData } from '../src/automations/automation-queue.service';
// The real consumer apps/worker runs in production — imported, not
// re-implemented, so these tests exercise the actual job contract.
import { processAutomationStepJob } from '../../worker/src/automation-queue';
import { callApi } from '../../worker/src/api-client';
import { listen } from './webhook-queue-harness';

function redisConnection() {
  const url = new URL(process.env.REDIS_URL ?? 'redis://127.0.0.1:6379');
  return { host: url.hostname, port: Number(url.port || 6379), maxRetriesPerRequest: null };
}

let queue: Queue<AutomationStepJobData> | undefined;

/** Read/repair handle on the real `automation-step` queue in the test Redis. */
export function automationQueue(): Queue<AutomationStepJobData> {
  queue ??= new Queue<AutomationStepJobData>(AUTOMATION_QUEUE_NAME, {
    connection: redisConnection(),
    prefix: queuePrefixFromEnv(),
  });
  return queue;
}

export async function closeAutomationQueue(): Promise<void> {
  await queue?.close();
  queue = undefined;
}

/** Every queued step job for one run, oldest first (delayed jobs included). */
export async function queuedStepsFor(runId: string): Promise<Array<Job<AutomationStepJobData>>> {
  const jobs = await automationQueue().getJobs(['waiting', 'delayed', 'prioritized', 'paused'], 0, 200);
  return jobs.filter((job) => job.data?.runId === runId);
}

/** Calls the worker-only execution endpoint exactly as apps/worker does. */
export async function callStepEndpoint(app: INestApplication, runId: string): Promise<string> {
  const res = await request(app.getHttpServer())
    .post(`/internal/automations/runs/${runId}/step`)
    .set('authorization', `Bearer ${process.env.INTERNAL_WORKER_SECRET}`);
  if (res.status !== 200) throw new Error(`step endpoint returned ${res.status}: ${JSON.stringify(res.body)}`);
  return res.body.outcome as string;
}

/**
 * Stands in for apps/worker without running one: takes this run's queued job
 * off the real queue and delivers it to the execution endpoint. Returns
 * `not-queued` when nothing was waiting, which is itself an assertion that
 * the previous step did (or did not) enqueue.
 *
 * `ignoreDelay` delivers a delayed job immediately — how a DELAY node is
 * tested without waiting out its wall-clock timer.
 */
export async function deliverNextStep(
  app: INestApplication,
  runId: string,
  options: { ignoreDelay?: boolean } = {},
): Promise<string> {
  const jobs = await queuedStepsFor(runId);
  const job = options.ignoreDelay ? jobs[0] : jobs.find((entry) => !entry.opts.delay || entry.opts.delay <= 0);
  if (!job) return 'not-queued';
  await job.remove();
  return callStepEndpoint(app, runId);
}

/** Drives a run to completion, one step at a time. Returns the outcomes in order. */
export async function drainRun(
  app: INestApplication,
  runId: string,
  options: { ignoreDelay?: boolean; max?: number } = {},
): Promise<string[]> {
  const outcomes: string[] = [];
  for (let index = 0; index < (options.max ?? 20); index += 1) {
    const outcome = await deliverNextStep(app, runId, { ignoreDelay: options.ignoreDelay ?? true });
    outcomes.push(outcome);
    if (outcome === 'not-queued' || outcome === 'completed' || outcome === 'failed' || outcome === 'skipped') break;
  }
  return outcomes;
}

export interface RunningAutomationWorker {
  completed: Array<{ jobId: string; runId: string; outcome: string | null }>;
  failed: Array<{ jobId: string; error: string }>;
  close: () => Promise<void>;
}

/** A real BullMQ consumer running apps/worker's processor against the test app over HTTP. */
export async function startAutomationWorker(
  app: INestApplication,
  options: { concurrency?: number } = {},
): Promise<RunningAutomationWorker> {
  const baseUrl = await listen(app);
  const completed: RunningAutomationWorker['completed'] = [];
  const failed: RunningAutomationWorker['failed'] = [];
  const worker = new Worker<AutomationStepJobData>(
    AUTOMATION_QUEUE_NAME,
    (job: Job<AutomationStepJobData>) =>
      processAutomationStepJob(job, (path, body) => callApi(baseUrl, process.env.INTERNAL_WORKER_SECRET!, path, body)),
    { connection: redisConnection(), concurrency: options.concurrency ?? 5, prefix: queuePrefixFromEnv() },
  );
  worker.on('completed', (job, result: { runId: string; outcome: string | null }) => {
    completed.push({ jobId: String(job.id), runId: result.runId, outcome: result.outcome });
  });
  worker.on('failed', (job, error) => failed.push({ jobId: String(job?.id), error: error.message }));
  worker.on('error', () => {});
  await worker.waitUntilReady();
  return { completed, failed, close: () => worker.close() };
}

// --- graph builders -------------------------------------------------------

export interface GraphBuilderOptions {
  trigger?: { operator?: 'any' | 'equals' | 'contains' | 'starts_with'; value?: string; caseSensitive?: boolean };
}

/** trigger -> one action node. */
export function linearGraph(
  action: AutomationGraph['nodes'][number],
  options: GraphBuilderOptions = {},
): AutomationGraph {
  return {
    version: 1,
    nodes: [triggerNode(options), action],
    edges: [{ id: 'e1', source: 'trigger', target: action.id, branch: null }],
  };
}

export function triggerNode(options: GraphBuilderOptions = {}): AutomationGraph['nodes'][number] {
  return {
    id: 'trigger',
    type: 'TRIGGER_MESSAGE_RECEIVED',
    position: { x: 0, y: 0 },
    config: {
      operator: options.trigger?.operator ?? 'contains',
      value: options.trigger?.value ?? 'price',
      caseSensitive: options.trigger?.caseSensitive ?? false,
    },
  };
}

export function sendTextNode(id: string, text: string): AutomationGraph['nodes'][number] {
  return { id, type: 'ACTION_SEND_TEXT', position: { x: 0, y: 120 }, config: { text } };
}

export function sendTemplateNode(id: string, templateId: string | null, bodyParameters: string[] = []): AutomationGraph['nodes'][number] {
  return {
    id,
    type: 'ACTION_SEND_TEMPLATE',
    position: { x: 0, y: 120 },
    config: { templateId, bodyParameters, headerParameter: null },
  };
}

export function delayNode(id: string, amount: number, unit: 'minutes' | 'hours' | 'days' = 'minutes'): AutomationGraph['nodes'][number] {
  return { id, type: 'ACTION_DELAY', position: { x: 0, y: 240 }, config: { amount, unit } };
}

export function webhookNode(id: string, url: string, body: Record<string, unknown> = {}): AutomationGraph['nodes'][number] {
  return { id, type: 'ACTION_WEBHOOK', position: { x: 0, y: 360 }, config: { url, body } };
}

export function conditionNode(
  id: string,
  operator: 'equals' | 'contains' | 'starts_with' | 'not_contains',
  value: string,
): AutomationGraph['nodes'][number] {
  return { id, type: 'CONDITION_MESSAGE_TEXT', position: { x: 0, y: 120 }, config: { operator, value, caseSensitive: false } };
}

export function edge(source: string, target: string, branch: 'YES' | 'NO' | null = null) {
  return { id: `e-${source}-${target}-${branch ?? 'x'}-${randomUUID().slice(0, 8)}`, source, target, branch };
}

export function aiAgentNode(
  id: string,
  config: { sendReply?: boolean } = {},
): AutomationGraph['nodes'][number] {
  return { id, type: 'ACTION_AI_AGENT', position: { x: 0, y: 480 }, config: { sendReply: config.sendReply ?? true } };
}
