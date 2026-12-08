import IORedis from 'ioredis';
import { loadEnv } from './env';

/**
 * Carries the two reconciliation sweeps: campaign-recovery (restarts dispatch
 * chains that died) and webhook-replay (enqueues processing jobs for webhook
 * events that are due a retry or were stranded — it processes nothing
 * itself). Both are registered by apps/api as BullMQ repeatable jobs and
 * executed here — see apps/worker/src/main.ts#processMaintenance.
 */
export const MAINTENANCE_QUEUE_NAME = 'platform-maintenance';

export function createRedisConnection(): IORedis {
  const env = loadEnv();
  // BullMQ requires maxRetriesPerRequest: null for its blocking commands.
  return new IORedis(env.REDIS_URL, { maxRetriesPerRequest: null });
}
