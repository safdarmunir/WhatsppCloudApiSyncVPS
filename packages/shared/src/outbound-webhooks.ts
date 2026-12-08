import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';

/**
 * Outbound (tenant) webhooks: CloudVision -> a customer system such as n8n.
 * Unrelated to Meta's inbound webhook (see webhook-signature.ts).
 */

/** Event types a subscription may subscribe to. */
export const OUTBOUND_WEBHOOK_EVENT_TYPES = [
  'message.received',
  'message.sent',
  'message.delivered',
  'message.read',
  'message.failed',
] as const;

export type OutboundWebhookEventType = (typeof OUTBOUND_WEBHOOK_EVENT_TYPES)[number];

/**
 * Sent only by "send test webhook" to the one subscription being tested —
 * never subscribable and never fanned out.
 */
export const OUTBOUND_WEBHOOK_TEST_EVENT_TYPE = 'webhook.test';

/** Envelope `version`. Bump only for a breaking change to the envelope shape. */
export const OUTBOUND_WEBHOOK_ENVELOPE_VERSION = '1';

export interface OutboundWebhookEnvelope<TData = Record<string, unknown>> {
  version: typeof OUTBOUND_WEBHOOK_ENVELOPE_VERSION;
  /** Stable event id — identical on every retry. Consumers dedupe on it. */
  id: string;
  type: string;
  createdAt: string;
  data: TData;
}

export const OUTBOUND_WEBHOOK_HEADERS = {
  EVENT_ID: 'X-CloudVision-Event-Id',
  EVENT_TYPE: 'X-CloudVision-Event-Type',
  DELIVERY_ID: 'X-CloudVision-Delivery-Id',
  TIMESTAMP: 'X-CloudVision-Timestamp',
  SIGNATURE: 'X-CloudVision-Signature',
} as const;

const SECRET_PREFIX = 'whsec_';

/** A new signing secret: "whsec_" + 32 random bytes, base64url. */
export function generateOutboundWebhookSecret(): string {
  return `${SECRET_PREFIX}${randomBytes(32).toString('base64url')}`;
}

/**
 * The signature of one delivery attempt.
 *
 *     signedPayload = `${timestamp}.${rawBody}`
 *     signature     = "v1=" + hex(HMAC-SHA256(key = secret as UTF-8, signedPayload))
 *
 * `timestamp` is the X-CloudVision-Timestamp header (Unix seconds) and
 * `rawBody` the exact bytes of the request body — verify against the raw
 * body as received, never against re-serialized JSON.
 */
export function signOutboundWebhook(secret: string, timestamp: string | number, rawBody: string): string {
  const digest = createHmac('sha256', secret).update(`${timestamp}.${rawBody}`, 'utf8').digest('hex');
  return `v1=${digest}`;
}

export interface VerifyOutboundWebhookInput {
  secret: string;
  rawBody: string;
  timestampHeader: string | undefined;
  signatureHeader: string | undefined;
  /** Reject timestamps further than this from `nowSeconds`. Default 300. */
  toleranceSeconds?: number;
  nowSeconds?: number;
}

/**
 * Reference verifier for consumers (and this codebase's own tests). Returns
 * true only for a well-formed, current, matching v1 signature. Several
 * space- or comma-separated signatures are accepted, so a future dual-secret
 * rotation window needs no consumer change.
 */
export function verifyOutboundWebhookSignature(input: VerifyOutboundWebhookInput): boolean {
  const { secret, rawBody, timestampHeader, signatureHeader } = input;
  if (!timestampHeader || !signatureHeader || !/^\d{1,12}$/.test(timestampHeader)) return false;

  const tolerance = input.toleranceSeconds ?? 300;
  const now = input.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (Math.abs(now - Number(timestampHeader)) > tolerance) return false;

  const expected = Buffer.from(signOutboundWebhook(secret, timestampHeader, rawBody), 'utf8');
  return signatureHeader
    .split(/[\s,]+/)
    .filter((candidate) => candidate.startsWith('v1='))
    .some((candidate) => {
      const provided = Buffer.from(candidate, 'utf8');
      return provided.length === expected.length && timingSafeEqual(provided, expected);
    });
}

const eventTypeSchema = z.enum(OUTBOUND_WEBHOOK_EVENT_TYPES);

const urlSchema = z
  .string()
  .trim()
  .min(1, 'A webhook URL is required.')
  .max(2048, 'The webhook URL must be at most 2048 characters.');

const subscribedEventsSchema = z
  .array(eventTypeSchema)
  .min(1, 'Subscribe to at least one event type.')
  .max(OUTBOUND_WEBHOOK_EVENT_TYPES.length)
  .transform((events) => [...new Set(events)]);

export const createOutboundWebhookSchema = z.object({
  url: urlSchema,
  description: z.string().trim().max(200).optional(),
  events: subscribedEventsSchema,
  isActive: z.boolean().optional(),
});
export type CreateOutboundWebhookInput = z.infer<typeof createOutboundWebhookSchema>;

export const updateOutboundWebhookSchema = z
  .object({
    url: urlSchema.optional(),
    description: z.string().trim().max(200).nullable().optional(),
    events: subscribedEventsSchema.optional(),
    isActive: z.boolean().optional(),
  })
  .refine((value) => Object.values(value).some((field) => field !== undefined), {
    message: 'Provide at least one field to update.',
  });
export type UpdateOutboundWebhookInput = z.infer<typeof updateOutboundWebhookSchema>;

export const OUTBOUND_WEBHOOK_DELIVERY_STATUSES = [
  'PENDING',
  'PROCESSING',
  'RETRYING',
  'DELIVERED',
  'FAILED',
  'CANCELLED',
] as const;

export const listOutboundWebhookDeliveriesQuerySchema = z.object({
  subscriptionId: z.string().uuid().optional(),
  status: z.enum(OUTBOUND_WEBHOOK_DELIVERY_STATUSES).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
export type ListOutboundWebhookDeliveriesQuery = z.infer<typeof listOutboundWebhookDeliveriesQuerySchema>;
