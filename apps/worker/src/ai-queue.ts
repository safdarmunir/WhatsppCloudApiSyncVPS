import { UnrecoverableError, type Job } from 'bullmq';
import type { CallApi } from './api-client';

/** Must match apps/api's AI_QUEUE_NAME exactly. */
export const AI_QUEUE_NAME = 'ai-response';
/** Must match apps/api's AI_RESPONSE_JOB exactly. */
export const AI_RESPONSE_JOB = 'generate-ai-response';

/**
 * The whole job payload: which inbound message to answer. Never the message
 * text, the prompt, or any provider credential.
 */
export interface AiResponseJobData {
  organizationId: string;
  companyId: string;
  messageId: string;
  attempt?: number;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Consumer for `ai-response`: hands one inbound message to apps/api, which
 * claims the generation in PostgreSQL, calls the workspace's AI provider and
 * records the outcome.
 *
 * A failed or retry-scheduled generation is still a successful callback — its
 * retry schedule lives in the database and is re-enqueued by the API — so
 * BullMQ only retries when the API itself could not be reached.
 */
export async function processAiResponseJob(
  job: Pick<Job<AiResponseJobData>, 'id' | 'data'>,
  callApi: CallApi,
): Promise<{ messageId: string; outcome: string | null }> {
  const data = job.data;
  if (!data || typeof data.messageId !== 'string' || !UUID_PATTERN.test(data.messageId)) {
    throw new UnrecoverableError(`AI job ${job.id ?? 'unknown'} has no valid messageId — discarding.`);
  }
  const response = await callApi('/internal/ai/respond', {
    organizationId: data.organizationId,
    companyId: data.companyId,
    messageId: data.messageId,
    attempt: data.attempt ?? 1,
  });
  const outcome =
    response && typeof response === 'object' && typeof (response as { outcome?: unknown }).outcome === 'string'
      ? (response as { outcome: string }).outcome
      : null;
  return { messageId: data.messageId, outcome };
}
