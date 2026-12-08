import { UnrecoverableError, type Job } from 'bullmq';
import type { CallApi } from './api-client';

/** Must match apps/api's OUTBOUND_WEBHOOK_QUEUE_NAME exactly. */
export const OUTBOUND_WEBHOOK_QUEUE_NAME = 'outbound-webhook-delivery';
/** Must match apps/api's OUTBOUND_WEBHOOK_JOB exactly. */
export const OUTBOUND_WEBHOOK_JOB = 'deliver-outbound-webhook';
/** Maintenance job registered by apps/api's OutboundWebhookQueueService. */
export const OUTBOUND_WEBHOOK_SWEEP_JOB = 'outbound-webhook-sweep';

/**
 * The whole job payload: the id of a durable OutboundWebhookDelivery row.
 * Never the event body, destination URL or signing secret.
 */
export interface OutboundWebhookJobData {
  deliveryId: string;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Consumer for `outbound-webhook-delivery`: hands one delivery id to apps/api,
 * which claims the delivery in PostgreSQL, checks the destination, signs and
 * sends the request, and records the outcome and any retry schedule.
 *
 * A failed or retry-scheduled delivery is still a successful callback; only
 * an unreachable API throws, and BullMQ's transport retry handles that.
 */
export async function processOutboundWebhookJob(
  job: Pick<Job<OutboundWebhookJobData>, 'id' | 'data'>,
  callApi: CallApi,
): Promise<{ deliveryId: string; outcome: string | null }> {
  const deliveryId = job.data?.deliveryId;
  if (typeof deliveryId !== 'string' || !UUID_PATTERN.test(deliveryId)) {
    throw new UnrecoverableError(`Outbound webhook job ${job.id ?? 'unknown'} has no valid deliveryId — discarding.`);
  }
  const response = await callApi(`/internal/outbound-webhooks/deliveries/${deliveryId}/attempt`);
  const outcome =
    response && typeof response === 'object' && typeof (response as { outcome?: unknown }).outcome === 'string'
      ? (response as { outcome: string }).outcome
      : null;
  return { deliveryId, outcome };
}
