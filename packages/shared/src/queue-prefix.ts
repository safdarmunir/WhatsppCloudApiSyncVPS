/**
 * BullMQ key prefix.
 *
 * Queue *names* are a contract between apps/api and apps/worker and must
 * match exactly, so they cannot be varied per environment. BullMQ namespaces
 * every key it writes as `{prefix}:{queueName}:...`, and that prefix is free
 * to differ — which is what keeps the integration test suite's jobs out of
 * the queues a locally running development worker is consuming, without
 * either side needing its own Redis instance.
 *
 * Default `bull` is BullMQ's own, so development and production behaviour is
 * unchanged unless REDIS_QUEUE_PREFIX is set. The API test suite sets it (see
 * apps/api/test/setup-env.ts) so the dev worker never sees a test job.
 */
export const DEFAULT_QUEUE_PREFIX = 'bull';

export function resolveQueuePrefix(value: string | undefined): string {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : DEFAULT_QUEUE_PREFIX;
}

/**
 * Reads REDIS_QUEUE_PREFIX from the given environment bag.
 *
 * Typed as a loose record rather than `{ REDIS_QUEUE_PREFIX?: string }` so
 * Node's `ProcessEnv` (an index signature) satisfies it — this module is
 * part of the shared barrel, which the web app also typechecks.
 */
export function queuePrefixFromEnv(env: Record<string, string | undefined> = process.env): string {
  return resolveQueuePrefix(env.REDIS_QUEUE_PREFIX);
}
