/**
 * Shared rules for the BullMQ jobs apps/api produces.
 *
 * Every custom job id in this codebase is built here, so the format rules
 * live in one tested place instead of being rediscovered per queue.
 */

/**
 * BullMQ (5.x, see Job.validateOptions) rejects a custom job id that:
 * - is empty,
 * - is an integer string (it would collide with BullMQ's own numeric ids),
 * - contains ':' — unless it has exactly three ':'-separated segments, a
 *   compatibility carve-out reserved for BullMQ's legacy repeatable jobs.
 *
 * `queue.add()` throws synchronously-ish for these, before anything reaches
 * Redis. We never use the three-segment carve-out: ':' is Redis's key
 * separator for BullMQ and the exception is explicitly slated for removal, so
 * any ':' is rejected here.
 */
export function assertValidCustomJobId(jobId: string): string {
  if (jobId.length === 0) {
    throw new Error('BullMQ job id must not be empty.');
  }
  if (`${parseInt(jobId, 10)}` === jobId) {
    throw new Error(`BullMQ job id must not be an integer: ${jobId}`);
  }
  if (jobId.includes(':')) {
    throw new Error(`BullMQ job id must not contain ':': ${jobId}`);
  }
  return jobId;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Canonical lowercase form, so one UUID can never yield two different job ids. */
function canonicalUuid(value: string, label: string): string {
  if (!UUID_PATTERN.test(value)) {
    throw new Error(`${label} must be a canonical UUID to build a job id, got: ${value}`);
  }
  return value.toLowerCase();
}

/**
 * Deterministic id of one campaign dispatch tick:
 *
 *     campaign-tick_<campaignId>_<dispatchRunId>_<sequence>
 *
 * - Deterministic: the same (campaign, generation, position) always maps to
 *   the same id, so enqueueing the same tick twice is a BullMQ no-op — the
 *   idempotency the tick chain relies on.
 * - Collision-free: both ids are validated canonical UUIDs (fixed width, hex
 *   and '-' only) and the sequence is a non-negative safe integer, while '_'
 *   appears only as the separator — so distinct inputs can never produce the
 *   same string.
 * - Operationally legible: the three parts can be read straight off a job in
 *   Redis or in the ops dead-letter view.
 *
 * The previous format used ':' separators (`campaign-tick:<c>:<r>:<s>`,
 * four segments), which BullMQ rejects — every tick enqueue failed.
 */
export function buildCampaignTickJobId(campaignId: string, dispatchRunId: string, sequence: number): string {
  const campaign = canonicalUuid(campaignId, 'campaignId');
  const run = canonicalUuid(dispatchRunId, 'dispatchRunId');
  if (!Number.isSafeInteger(sequence) || sequence < 0) {
    throw new Error(`sequence must be a non-negative safe integer to build a job id, got: ${sequence}`);
  }
  return assertValidCustomJobId(`campaign-tick_${campaign}_${run}_${sequence}`);
}

/**
 * Upper bound on one producer call to Redis.
 *
 * BullMQ's clients are created with `maxRetriesPerRequest: null`, so a
 * command issued while Redis is unreachable waits forever rather than
 * rejecting. Unbounded, a Redis outage would hang the HTTP request (or worker
 * callback) that tried to enqueue. A bounded failure lets the caller record
 * the failure durably and move on.
 */
export const QUEUE_CALL_TIMEOUT_MS = 2_000;

export function withQueueTimeout<T>(operation: Promise<T>, timeoutMs = QUEUE_CALL_TIMEOUT_MS): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    operation,
    new Promise<T>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`Redis call timed out after ${timeoutMs}ms`)), timeoutMs);
      timer.unref();
    }),
  ]).finally(() => clearTimeout(timer));
}
