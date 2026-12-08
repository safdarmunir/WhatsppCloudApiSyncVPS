import { z } from 'zod';

/**
 * Stand-in payee number for development and tests. Never a real account: a
 * production boot that still carries this value is refused (see below), so a
 * misconfigured deploy fails fast instead of showing customers a fake number.
 */
export const UNCONFIGURED_MANUAL_PAYMENT_NUMBER = '00000000000';

const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    API_PORT: z.coerce.number().int().positive().default(4100),
    DATABASE_URL: z.string().min(1, 'DATABASE_URL is required.'),
    REDIS_URL: z.string().min(1, 'REDIS_URL is required.'),
    // BullMQ key prefix. Queue names are a fixed contract with apps/worker,
    // so isolation between a dev worker and the test suite is done here
    // instead. Defaults to BullMQ's own 'bull' — development and production
    // behave exactly as before unless this is set.
    REDIS_QUEUE_PREFIX: z.string().trim().min(1).default('bull'),
    WEB_ORIGIN: z.string().min(1, 'WEB_ORIGIN is required.'),
    SESSION_COOKIE_NAME: z.string().min(1).default('cv_session'),
    SESSION_TTL_HOURS: z.coerce.number().int().positive().default(168),
    CREDENTIAL_ENCRYPTION_PROVIDER: z
      .enum(['development', 'env-key', 'kms'])
      .default('development'),
    CREDENTIAL_ENCRYPTION_KEY: z.string().optional(),
    // Which EmailProvider (see apps/api/src/email/) handles account-email
    // verification. 'manual' (the default, and the currently supported
    // production path) never sends anything — a workspace can reach
    // PLAN_SELECTION and PENDING_APPROVAL with emailVerifiedAt still null,
    // and a SUPER_ADMIN verifies/approves by hand. 'smtp' is readiness for
    // a future real provider — no SMTP transport is integrated yet (see
    // SmtpEmailProvider), so do not switch to it in production until one is.
    EMAIL_VERIFICATION_MODE: z.enum(['manual', 'smtp']).default('manual'),
    // Manual payment verification (no gateway). The one number every
    // mobile-wallet and Raast/bank transfer is settled to, surfaced to the
    // customer through GET /billing/overview so the frontend never hardcodes
    // it. Supplied per environment — deliberately NOT a real number in
    // source, so no payee account is published in this repository. The
    // placeholder keeps development and tests booting; production must set a
    // real value and is refused below if it does not.
    MANUAL_PAYMENT_NUMBER: z.string().trim().min(4).default(UNCONFIGURED_MANUAL_PAYMENT_NUMBER),
    /// Optional display name for the payee shown beside the number.
    MANUAL_PAYMENT_NAME: z.string().trim().max(160).optional(),
    MANUAL_PAYMENT_BANK_NAME: z.string().trim().max(100).optional(),
    MANUAL_PAYMENT_ACCOUNT_NUMBER: z.string().trim().min(4).max(64).optional(),
    MANUAL_PAYMENT_IBAN: z.string().trim().min(15).max(34).optional(),
    // AI Agent. Provider credentials are NOT configured here: each workspace
    // connects its own provider and its key is stored encrypted (see
    // AiProviderKeyCipher), so no AI key ever lives in server environment or
    // source. These only bound and switch the feature.
    AI_REQUEST_TIMEOUT_MS: z.coerce.number().int().positive().max(120_000).default(30_000),
    AI_MAX_OUTPUT_TOKENS: z.coerce.number().int().positive().max(4_000).default(600),
    /// Deterministic offline provider for local development and the test
    /// suite. Rejected outright under NODE_ENV=production below.
    AI_LOCAL_MOCK: z
      .enum(['true', 'false'])
      .default('false')
      .transform((value) => value === 'true'),
    // Meta Embedded Signup — all optional. Absent means "Connect with Meta"
    // reports itself as not configured rather than failing at boot; manual
    // setup keeps working either way.
    META_APP_ID: z.string().optional(),
    META_APP_SECRET: z.string().optional(),
    META_CONFIG_ID: z.string().optional(),
    META_GRAPH_API_VERSION: z.string().min(1).default('v21.0'),
    // Local development/testing only — when true, WhatsAppModule wraps the
    // real MetaGraphClient so deleteTemplate is intercepted (never hits the
    // real Graph API) for the one fake access token the local WhatsApp test
    // seed uses (see packages/database/src/seed-local-whatsapp-test.ts and
    // meta-graph-client.local-mock.ts). Every other call, and deleteTemplate
    // for any real token, still goes to the real client. Rejected outright
    // below whenever NODE_ENV=production.
    // z.coerce.boolean() is deliberately NOT used here — it coerces via
    // Boolean(value), so the string "false" (non-empty) would coerce to
    // true. An explicit true/false enum avoids that trap.
    META_GRAPH_MOCK: z
      .enum(['true', 'false'])
      .default('false')
      .transform((value) => value === 'true'),
    // Platform-level, long-lived Business Integration System User access
    // token, generated once in CloudVision's own Meta Business Settings
    // (System Users → generate token, scoped to whatsapp_business_management
    // + business_management on the CloudVision Business Portfolio that is
    // registered as this app's Tech Provider/Solution Partner business).
    // Required only by the Meta-hosted, zero-JS Embedded Signup flow: that
    // flow never returns a per-customer authorization code, so there is no
    // customer-scoped token to exchange — after Meta grants CloudVision
    // partner access to a customer's WABA (see the account_update /
    // PARTNER_ADDED webhook), this single platform-level token is what lets
    // the backend call the Graph API on that WABA's behalf (list phone
    // numbers, subscribe the webhook). Never per-customer, never sent to the
    // browser, never logged. Optional at boot — absent means the hosted
    // flow fails closed with a clear error instead of the SDK-based
    // code-exchange flow, which keeps working regardless.
    META_SYSTEM_USER_ACCESS_TOKEN: z.string().optional(),
    // Platform-level webhook verify token, used only for the GET handshake
    // (see docs/AUDIT_AND_BUILD_PLAN.md §8 — one app-level token, never a
    // per-tenant scan). POST payload integrity always uses META_APP_SECRET
    // via X-Hub-Signature-256, independent of this value. Optional at boot;
    // absent means the GET verify route always fails closed.
    META_WEBHOOK_VERIFY_TOKEN: z.string().optional(),
    // Public, internet-reachable origin for this API — used to build the
    // email-tracking pixel/click-redirect/unsubscribe links embedded in
    // campaign emails (an email client can never resolve API_INTERNAL_URL,
    // which is a container-internal address). Optional in dev, where it
    // falls back to http://localhost:${API_PORT}; must be set to a real
    // public HTTPS URL in production or those links silently point nowhere
    // useful.
    PUBLIC_API_URL: z.string().optional(),
    // Shared bearer secret apps/worker sends when calling this API's
    // internal campaign-tick endpoint (POST /internal/campaigns/:id/tick).
    // Required in every environment — that route has no session cookie to
    // check, so an absent/guessable secret would leave it wide open.
    INTERNAL_WORKER_SECRET: z
      .string()
      .min(16, 'INTERNAL_WORKER_SECRET must be at least 16 characters.'),
    // Least-severe level still emitted. Present in .env since the first
    // milestone but never actually read until now — the logger was hardcoded.
    // 'info' is accepted as an alias for Nest's 'log' — it is the conventional
    // name elsewhere and already appears in existing .env files, so rejecting
    // it would turn a cosmetic difference into a failed boot.
    LOG_LEVEL: z
      .enum(['error', 'warn', 'info', 'log', 'debug', 'verbose'])
      .default('log')
      .transform((value) => (value === 'info' ? ('log' as const) : value)),
    // json for production (machine-parseable, one object per line); text keeps
    // local development readable.
    LOG_FORMAT: z.enum(['json', 'text']).default('json'),
    // Whether Express should trust X-Forwarded-For and derive `req.ip` from
    // it. Must be true when the API sits behind a trusted reverse proxy
    // (Caddy/nginx/Cloudflare) — otherwise every request appears to come
    // from the proxy's own address and the per-IP auth rate limiting in
    // AuthThrottleService/RateLimitGuard would bucket the whole internet
    // together, locking out real users. Must stay false when the API is
    // exposed directly, because a client could then spoof X-Forwarded-For
    // and give itself a fresh rate-limit bucket per request.
    // Same explicit true/false enum as META_GRAPH_MOCK — z.coerce.boolean()
    // would turn the string "false" into true.
    TRUST_PROXY: z
      .enum(['true', 'false'])
      .default('false')
      .transform((value) => value === 'true'),
    // Local development only: lets outbound webhook subscriptions target
    // http:// URLs and private/loopback addresses (e.g. a local n8n at
    // http://localhost:5678). Off by default; rejected below whenever
    // NODE_ENV=production, where every destination must be public HTTPS.
    // Same explicit true/false enum as META_GRAPH_MOCK.
    OUTBOUND_WEBHOOKS_ALLOW_PRIVATE_DESTINATIONS: z
      .enum(['true', 'false'])
      .default('false')
      .transform((value) => value === 'true'),
  })
  .superRefine((value, ctx) => {
    if (value.NODE_ENV === 'production' && value.CREDENTIAL_ENCRYPTION_PROVIDER === 'development') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['CREDENTIAL_ENCRYPTION_PROVIDER'],
        message:
          'CREDENTIAL_ENCRYPTION_PROVIDER=development is not allowed when NODE_ENV=production.',
      });
    }
    if (value.NODE_ENV === 'production' && value.MANUAL_PAYMENT_NUMBER === UNCONFIGURED_MANUAL_PAYMENT_NUMBER) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['MANUAL_PAYMENT_NUMBER'],
        message:
          'MANUAL_PAYMENT_NUMBER must be set to the real payee number when NODE_ENV=production.',
      });
    }
    if (value.NODE_ENV === 'production') {
      for (const key of ['MANUAL_PAYMENT_BANK_NAME', 'MANUAL_PAYMENT_ACCOUNT_NUMBER', 'MANUAL_PAYMENT_IBAN'] as const) {
        if (!value[key]) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [key],
            message: `${key} must be configured when NODE_ENV=production.`,
          });
        }
      }
    }
    if (value.NODE_ENV === 'production' && value.AI_LOCAL_MOCK) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['AI_LOCAL_MOCK'],
        message: 'AI_LOCAL_MOCK=true is not allowed when NODE_ENV=production.',
      });
    }
    if (value.NODE_ENV === 'production' && value.META_GRAPH_MOCK) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['META_GRAPH_MOCK'],
        message: 'META_GRAPH_MOCK=true is not allowed when NODE_ENV=production.',
      });
    }
    if (value.NODE_ENV === 'production' && value.OUTBOUND_WEBHOOKS_ALLOW_PRIVATE_DESTINATIONS) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['OUTBOUND_WEBHOOKS_ALLOW_PRIVATE_DESTINATIONS'],
        message:
          'OUTBOUND_WEBHOOKS_ALLOW_PRIVATE_DESTINATIONS=true is not allowed when NODE_ENV=production.',
      });
    }
    if (
      (value.CREDENTIAL_ENCRYPTION_PROVIDER === 'development' ||
        value.CREDENTIAL_ENCRYPTION_PROVIDER === 'env-key') &&
      !value.CREDENTIAL_ENCRYPTION_KEY
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['CREDENTIAL_ENCRYPTION_KEY'],
        message: `CREDENTIAL_ENCRYPTION_KEY is required when CREDENTIAL_ENCRYPTION_PROVIDER=${value.CREDENTIAL_ENCRYPTION_PROVIDER}.`,
      });
    }
    // Validate the key's shape at boot rather than at first use. Without
    // this, a malformed key only surfaces the first time someone saves a
    // WhatsApp credential — long after deploy. Never logs the key itself,
    // only its decoded length.
    if (value.CREDENTIAL_ENCRYPTION_KEY) {
      const decodedLength = Buffer.from(value.CREDENTIAL_ENCRYPTION_KEY, 'base64').length;
      if (decodedLength !== 32) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['CREDENTIAL_ENCRYPTION_KEY'],
          message: `CREDENTIAL_ENCRYPTION_KEY must be base64 of exactly 32 bytes (decoded to ${decodedLength}).`,
        });
      }
    }

    // --- Production-only fail-fast checks (P0-5) ---
    // A production deploy must never silently inherit a development-grade
    // default. Each check below turns a silent security downgrade into a
    // refusal to boot, with a message naming the exact variable.
    if (value.NODE_ENV === 'production') {
      // Session cookies are only marked `secure` in production (see
      // auth/cookie.util.ts), which is useless if the origin is plain HTTP:
      // the browser would refuse to store the cookie at all.
      if (!value.WEB_ORIGIN.startsWith('https://')) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['WEB_ORIGIN'],
          message:
            'WEB_ORIGIN must be an https:// URL when NODE_ENV=production — session cookies are set with `secure: true` and a browser will not store them over plain HTTP.',
        });
      }
      if (value.PUBLIC_API_URL && !value.PUBLIC_API_URL.startsWith('https://')) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['PUBLIC_API_URL'],
          message: 'PUBLIC_API_URL must be an https:// URL when NODE_ENV=production.',
        });
      }
      // The webhook route is the only unauthenticated write path into the
      // platform. Without META_APP_SECRET every payload fails signature
      // verification and every inbound message is silently rejected; without
      // META_WEBHOOK_VERIFY_TOKEN the GET handshake can never succeed, so
      // Meta cannot register the callback at all. Both are required rather
      // than optional in production so the failure is a loud boot error
      // instead of a silently dead inbox.
      if (!value.META_APP_SECRET) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['META_APP_SECRET'],
          message:
            'META_APP_SECRET is required when NODE_ENV=production — without it every Meta webhook fails signature verification and no inbound message is ever processed.',
        });
      }
      if (!value.META_WEBHOOK_VERIFY_TOKEN) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['META_WEBHOOK_VERIFY_TOKEN'],
          message:
            'META_WEBHOOK_VERIFY_TOKEN is required when NODE_ENV=production — without it the Meta webhook GET handshake always fails and the callback URL cannot be registered.',
        });
      }
      // 16 chars is acceptable for a local dev value; a real deployment's
      // shared worker secret should carry full entropy.
      if (value.INTERNAL_WORKER_SECRET.length < 32) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['INTERNAL_WORKER_SECRET'],
          message:
            'INTERNAL_WORKER_SECRET must be at least 32 characters when NODE_ENV=production.',
        });
      }
    }
  });

export type AppEnv = z.infer<typeof envSchema>;

let cached: AppEnv | undefined;

/**
 * Fails fast at boot with every missing/invalid variable listed at once,
 * rather than surfacing a confusing runtime error the first time a route
 * touches the missing config.
 */
export function loadEnv(): AppEnv {
  if (cached) return cached;
  const parsed = envSchema.safeParse(process.env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`);
    throw new Error(`Invalid environment configuration:\n  - ${issues.join('\n  - ')}`);
  }
  cached = parsed.data;
  return cached;
}

/** Test-only escape hatch to reset the cached config between test files. */
export function resetEnvCacheForTests(): void {
  cached = undefined;
}
