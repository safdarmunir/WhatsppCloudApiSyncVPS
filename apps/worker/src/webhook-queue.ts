import { UnrecoverableError, type Job } from 'bullmq';
import type { CallApi } from './api-client';

/** Must match apps/api's WEBHOOK_PROCESSING_QUEUE_NAME exactly. */
export const WEBHOOK_PROCESSING_QUEUE_NAME = 'meta-webhook-processing';
/** Must match apps/api's WEBHOOK_PROCESSING_JOB exactly. */
export const WEBHOOK_PROCESSING_JOB = 'process-webhook-event';

/**
 * The whole job payload: the id of a durable MetaWebhookEvent row. Never the
 * webhook payload or any credential — apps/api loads everything else from
 * PostgreSQL, which is the source of truth.
 */
export interface WebhookProcessingJobData {
  webhookEventId: string;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Consumer for `meta-webhook-processing`: hands one event id to apps/api's
 * worker-authenticated execution endpoint, which claims the event in
 * PostgreSQL, processes it and records the outcome.
 *
 * This is the only path that executes webhook business logic. It is safe
 * for the same event to be delivered more than once (duplicate jobs, a
 * BullMQ re-delivery after a stall, two workers) — the database claim lets
 * exactly one proceed and the others return `skipped`.
 *
 * A thrown error means the API could not be reached or could not run the
 * claim; BullMQ's delivery retry handles that. A processing *failure* is not
 * an error here — apps/api records it as FAILED with its own backoff and
 * answers 2xx.
 */
export async function processWebhookEventJob(
  job: Pick<Job<WebhookProcessingJobData>, 'id' | 'data'>,
  callApi: CallApi,
): Promise<{ webhookEventId: string; outcome: string | null }> {
  const webhookEventId = job.data?.webhookEventId;
  // Malformed payloads fail permanently rather than being re-delivered
  // against an endpoint that can never accept them.
  if (typeof webhookEventId !== 'string' || !UUID_PATTERN.test(webhookEventId)) {
    throw new UnrecoverableError(
      `Webhook processing job ${job.id ?? 'unknown'} has no valid webhookEventId — discarding.`,
    );
  }

  const response = await callApi(`/internal/webhooks/events/${webhookEventId}/process`);
  const outcome =
    response && typeof response === 'object' && typeof (response as { outcome?: unknown }).outcome === 'string'
      ? (response as { outcome: string }).outcome
      : null;
  return { webhookEventId, outcome };
}
