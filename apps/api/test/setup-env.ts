import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { config as loadDotenv } from 'dotenv';
import { beforeEach } from 'vitest';
import { RateLimitGuard } from '../src/common/rate-limit.guard';

loadDotenv({ path: path.resolve(__dirname, '../../../.env') });

if (!process.env.TEST_DATABASE_URL) {
  throw new Error(
    'TEST_DATABASE_URL must be set (see .env.example) to run the API integration suite.',
  );
}

process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
process.env.DIRECT_DATABASE_URL = process.env.TEST_DATABASE_URL;
process.env.NODE_ENV = 'test';
process.env.WEB_ORIGIN = process.env.WEB_ORIGIN ?? 'http://localhost:3100';
process.env.REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6379';
// Queue isolation. Queue *names* are a fixed contract with apps/worker, so
// they cannot differ here; BullMQ's key prefix can. Pinning it to a test
// value means a developer's running worker (watching the default 'bull'
// prefix) never sees — or steals — a job this suite enqueues, so the
// worker no longer has to be paused to run the tests.
process.env.REDIS_QUEUE_PREFIX = process.env.REDIS_QUEUE_PREFIX ?? 'bull-apitest';
process.env.CREDENTIAL_ENCRYPTION_PROVIDER = 'development';
process.env.CREDENTIAL_ENCRYPTION_KEY =
  process.env.CREDENTIAL_ENCRYPTION_KEY ?? randomBytes(32).toString('base64');
// Deterministic, non-secret test values so the webhook signature/verify
// tests never depend on whatever (if anything) happens to be in the local
// .env file.
process.env.META_APP_SECRET = 'test-meta-app-secret';
process.env.META_WEBHOOK_VERIFY_TOKEN = 'test-webhook-verify-token';
process.env.INTERNAL_WORKER_SECRET =
  process.env.INTERNAL_WORKER_SECRET ?? randomBytes(32).toString('base64');
// Outbound webhook delivery tests post to a real HTTP server on 127.0.0.1.
// Tests of the production destination policy override it explicitly (see
// createTestApp's outboundWebhookDestinationPolicy option).
process.env.OUTBOUND_WEBHOOKS_ALLOW_PRIVATE_DESTINATIONS = 'true';
// The AI suite must never make a paid call: the deterministic local provider
// is selected by a fake key, and env.ts refuses this flag under
// NODE_ENV=production so it cannot leak into a deployment.
process.env.AI_LOCAL_MOCK = 'true';

// RateLimitGuard keeps its fixed-window buckets in process-wide static
// state, and the whole suite runs in one process (fileParallelism: false)
// issuing every request from the same loopback address. Without this reset
// the volumetric caps on /auth/login and /auth/signup (see
// auth.controller.ts) would accumulate across unrelated test files and
// start returning 429 to tests that are not about rate limiting at all.
//
// Twenty test files already did exactly this in their own beforeEach; doing
// it once here covers every file uniformly, including those that only now
// exercise a rate-limited route. It resets the *volumetric* guard only —
// AuthThrottleService's failed-attempt lockout is deliberately left alone so
// the brute-force behaviour can be asserted end to end over HTTP
// (see auth-brute-force.test.ts).
beforeEach(() => {
  RateLimitGuard.resetForTests();
});
