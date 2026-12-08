import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';

/**
 * Public tenant API (/v1) — API keys, scopes and request contracts.
 * Node-only (uses node:crypto); never import from browser code.
 */

export const API_KEY_SCOPES = ['messages:send', 'templates:send', 'contacts:read', 'conversations:read'] as const;
export type ApiKeyScope = (typeof API_KEY_SCOPES)[number];

/** Every CloudVision API key starts with this, so it is recognizable in secret scanners. */
export const API_KEY_PREFIX = 'cv_live_';

/** Characters of the key shown in listings: the prefix plus 8 random characters. */
const DISPLAY_PREFIX_LENGTH = API_KEY_PREFIX.length + 8;

const API_KEY_PATTERN = /^cv_live_[A-Za-z0-9_-]{43}$/;

export interface GeneratedApiKey {
  /** The full secret — shown to the user once, never stored. */
  key: string;
  keyPrefix: string;
  keyHash: string;
}

/** "cv_live_" + base64url(32 random bytes): 256 bits of entropy. */
export function generateApiKey(): GeneratedApiKey {
  const key = `${API_KEY_PREFIX}${randomBytes(32).toString('base64url')}`;
  return { key, keyPrefix: key.slice(0, DISPLAY_PREFIX_LENGTH), keyHash: hashApiKey(key) };
}

/**
 * hex(SHA-256(key)). A slow password hash is unnecessary for a 256-bit random
 * secret, and a deterministic hash lets authentication look the key up by an
 * indexed column instead of scanning or comparing secrets.
 */
export function hashApiKey(key: string): string {
  return createHash('sha256').update(key, 'utf8').digest('hex');
}

/** Cheap shape check before any database lookup. */
export function looksLikeApiKey(value: string): boolean {
  return API_KEY_PATTERN.test(value);
}

const scopesSchema = z
  .array(z.enum(API_KEY_SCOPES))
  .min(1, 'Grant at least one scope.')
  .max(API_KEY_SCOPES.length)
  .transform((scopes) => [...new Set(scopes)]);

export const createApiKeySchema = z
  .object({
    name: z.string().trim().min(1, 'A name is required.').max(100),
    scopes: scopesSchema,
    expiresAt: z
      .string()
      .datetime({ offset: true, message: 'expiresAt must be an ISO-8601 timestamp.' })
      .refine((value) => new Date(value).getTime() > Date.now(), 'expiresAt must be in the future.')
      .optional(),
  })
  .strict();
export type CreateApiKeyInput = z.infer<typeof createApiKeySchema>;

export const updateApiKeySchema = z
  .object({
    name: z.string().trim().min(1).max(100).optional(),
    scopes: scopesSchema.optional(),
    isActive: z.boolean().optional(),
  })
  .strict()
  .refine((value) => Object.values(value).some((field) => field !== undefined), {
    message: 'Provide at least one field to update.',
  });
export type UpdateApiKeyInput = z.infer<typeof updateApiKeySchema>;

/**
 * Accepts "+923001234567" or "923001234567" (spaces, dashes and brackets
 * ignored) and normalizes to E.164 with a leading "+".
 */
const phoneSchema = z
  .string()
  .trim()
  .transform((value) => value.replace(/[\s\-().]/g, ''))
  .transform((value) => (value.startsWith('+') ? value : `+${value}`))
  .pipe(z.string().regex(/^\+[1-9]\d{6,14}$/, 'to must be a phone number in international format, e.g. 923001234567.'));

export const publicSendTextSchema = z
  .object({
    to: phoneSchema,
    text: z.string().trim().min(1, 'text must not be empty.').max(4096),
    contactName: z.string().trim().min(1).max(200).optional(),
  })
  .strict();
export type PublicSendTextInput = z.infer<typeof publicSendTextSchema>;

export const publicSendTemplateSchema = z
  .object({
    to: phoneSchema,
    templateId: z.string().uuid('templateId must be a template id.'),
    bodyParameters: z.array(z.string().trim().max(2000)).max(20).optional(),
    headerParameter: z.string().trim().max(2000).optional(),
    buttonParameters: z
      .array(
        z
          .object({
            index: z.number().int().min(0).max(9),
            type: z.enum(['quick_reply', 'url']),
            payload: z.string().trim().min(1).max(2000),
          })
          .strict(),
      )
      .max(10)
      .optional(),
    contactName: z.string().trim().min(1).max(200).optional(),
  })
  .strict();
export type PublicSendTemplateInput = z.infer<typeof publicSendTemplateSchema>;

const limitSchema = z.coerce.number().int().min(1).max(100).default(25);
const cursorSchema = z.string().min(1).max(500).optional();

export const publicListContactsQuerySchema = z
  .object({
    limit: limitSchema,
    cursor: cursorSchema,
    /** Exact match on the contact's phone number (indexed). */
    phone: phoneSchema.optional(),
  })
  .strict();
export type PublicListContactsQuery = z.infer<typeof publicListContactsQuerySchema>;

export const publicListConversationsQuerySchema = z
  .object({
    limit: limitSchema,
    cursor: cursorSchema,
    status: z.enum(['open', 'closed']).optional(),
  })
  .strict();
export type PublicListConversationsQuery = z.infer<typeof publicListConversationsQuerySchema>;

/** Idempotency-Key: 1–255 visible ASCII characters (a UUID is recommended). */
export const IDEMPOTENCY_KEY_PATTERN = /^[\x21-\x7E]{1,255}$/;
