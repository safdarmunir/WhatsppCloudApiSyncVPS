import { UnrecoverableError, type Job } from 'bullmq';
import type { CallApi } from './api-client';

/** Must match apps/api's CampaignQueueService.CAMPAIGN_QUEUE_NAME exactly. */
export const CAMPAIGN_QUEUE_NAME = 'campaign-dispatch';

/**
 * Repeatable maintenance job names. Must match apps/api's
 * CampaignQueueService exactly — the API registers the schedules, this
 * worker executes them.
 */
export const CAMPAIGN_SWEEP_JOB = 'campaign-recovery-sweep';
export const WEBHOOK_REPLAY_JOB = 'webhook-replay-sweep';

export interface CampaignTickJobData {
  campaignId: string;
  /**
   * Dispatch generation this tick belongs to (Campaign.dispatchRunId).
   * Forwarded to the API unchanged; the API refuses to act on a tick whose
   * generation no longer matches the campaign, which is what prevents two
   * dispatch chains running at once. Optional so a job enqueued by an older
   * build still deserialises across a deploy.
   */
  dispatchRunId?: string;
  /** Position in the chain — only ever used to build a unique jobId. */
  sequence?: number;
}

/**
 * Consumer for `campaign-dispatch` ticks. Thin by design: apps/api's
 * CampaignDispatchService does the claiming, sending and rescheduling when
 * called back; this only forwards the tick's identity. A non-2xx (including
 * the 503 the API returns when it cannot enqueue the next tick) throws, so
 * BullMQ records a failed attempt and retries with the job's own backoff.
 */
export async function processCampaignTick(
  job: Pick<Job<CampaignTickJobData>, 'id' | 'data'>,
  callApi: CallApi,
): Promise<void> {
  const { campaignId, dispatchRunId, sequence } = job.data ?? ({} as CampaignTickJobData);
  // Malformed job payloads must fail loudly and permanently rather than
  // being retried five times against an endpoint that can never accept them.
  if (!campaignId) {
    throw new UnrecoverableError(`Campaign tick job ${job.id ?? 'unknown'} has no campaignId — discarding.`);
  }
  await callApi(`/internal/campaigns/${campaignId}/tick`, { dispatchRunId, sequence });
}
