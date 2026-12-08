import { UnrecoverableError, type Job } from 'bullmq';
import type { CallApi } from './api-client';

/** Must match apps/api's AUTOMATION_QUEUE_NAME exactly. */
export const AUTOMATION_QUEUE_NAME = 'automation-step';
/** Must match apps/api's AUTOMATION_STEP_JOB exactly. */
export const AUTOMATION_STEP_JOB = 'run-automation-step';
/** Maintenance job registered by apps/api's AutomationQueueService. */
export const AUTOMATION_SWEEP_JOB = 'automation-run-sweep';

/**
 * The whole job payload: which run to advance. The node id is carried for
 * observability only — apps/api re-reads the run's own `currentNodeId` under
 * its claim, so a stale job can never execute the wrong step.
 */
export interface AutomationStepJobData {
  runId: string;
  nodeId: string;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Consumer for `automation-step`: hands one run id to apps/api, which claims
 * the run in PostgreSQL, executes exactly one node and records the outcome.
 *
 * A failed or retry-scheduled step is still a successful callback — its retry
 * schedule lives in the database — so BullMQ only retries when the API itself
 * could not be reached.
 */
export async function processAutomationStepJob(
  job: Pick<Job<AutomationStepJobData>, 'id' | 'data'>,
  callApi: CallApi,
): Promise<{ runId: string; outcome: string | null }> {
  const runId = job.data?.runId;
  if (typeof runId !== 'string' || !UUID_PATTERN.test(runId)) {
    throw new UnrecoverableError(`Automation job ${job.id ?? 'unknown'} has no valid runId — discarding.`);
  }
  const response = await callApi(`/internal/automations/runs/${runId}/step`);
  const outcome =
    response && typeof response === 'object' && typeof (response as { outcome?: unknown }).outcome === 'string'
      ? (response as { outcome: string }).outcome
      : null;
  return { runId, outcome };
}
