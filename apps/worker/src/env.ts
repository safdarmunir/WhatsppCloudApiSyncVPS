import { z } from 'zod';

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  REDIS_URL: z.string().min(1, 'REDIS_URL is required.'),
  // Must match apps/api's REDIS_QUEUE_PREFIX, or this worker watches a
  // different keyspace than the API enqueues into. Defaults to BullMQ's
  // own 'bull', so dev/prod are unchanged unless both sides set it.
  REDIS_QUEUE_PREFIX: z.string().trim().min(1).default('bull'),
  WORKER_CONCURRENCY: z.coerce.number().int().positive().default(5),
  // Parallel webhook processing jobs. Each is a short, database-only
  // callback into apps/api; kept separate from campaign concurrency so the
  // two workloads cannot starve each other.
  WEBHOOK_WORKER_CONCURRENCY: z.coerce.number().int().positive().default(5),
  // Parallel outbound webhook deliveries (tenant endpoints such as n8n). Each
  // is bounded by a 10s request timeout in apps/api; kept separate so a slow
  // customer endpoint can never delay inbound message processing.
  OUTBOUND_WEBHOOK_WORKER_CONCURRENCY: z.coerce.number().int().positive().default(5),
  AUTOMATION_WORKER_CONCURRENCY: z.coerce.number().int().positive().default(5),
  // Lower than the others on purpose: AI calls are slow and rate-limited.
  AI_WORKER_CONCURRENCY: z.coerce.number().int().positive().default(3),
  // Where to call back into apps/api's internal campaign-tick endpoint —
  // mirrors apps/web's own API_INTERNAL_URL env var.
  API_INTERNAL_URL: z.string().min(1, 'API_INTERNAL_URL is required.'),
  // Must match apps/api's INTERNAL_WORKER_SECRET exactly.
  INTERNAL_WORKER_SECRET: z.string().min(16, 'INTERNAL_WORKER_SECRET must be at least 16 characters.'),
  // Port the worker's health endpoint listens on. Never published to the
  // host in production — Compose's healthcheck reaches it from inside the
  // container, so it stays on the internal network.
  WORKER_HEALTH_PORT: z.coerce.number().int().positive().default(4200),
  // 'info' accepted as an alias for 'log' — see apps/api/src/env.ts.
  LOG_LEVEL: z
    .enum(['error', 'warn', 'info', 'log'])
    .default('log')
    .transform((value) => (value === 'info' ? ('log' as const) : value)),
  LOG_FORMAT: z.enum(['json', 'text']).default('json'),
}).superRefine((value, ctx) => {
  // Mirrors apps/api/src/env.ts: 16 chars is tolerated for local dev, but a
  // production worker must refuse to boot with a low-entropy shared secret
  // rather than start calling /internal/* with one.
  if (value.NODE_ENV === 'production' && value.INTERNAL_WORKER_SECRET.length < 32) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['INTERNAL_WORKER_SECRET'],
      message: 'INTERNAL_WORKER_SECRET must be at least 32 characters when NODE_ENV=production.',
    });
  }
});

export type WorkerEnv = z.infer<typeof envSchema>;

let cached: WorkerEnv | undefined;

export function loadEnv(): WorkerEnv {
  if (cached) return cached;
  const parsed = envSchema.safeParse(process.env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`);
    throw new Error(`Invalid worker environment configuration:\n  - ${issues.join('\n  - ')}`);
  }
  cached = parsed.data;
  return cached;
}

/** Test-only escape hatch to reset the cached config between test files. */
export function resetEnvCacheForTests(): void {
  cached = undefined;
}
