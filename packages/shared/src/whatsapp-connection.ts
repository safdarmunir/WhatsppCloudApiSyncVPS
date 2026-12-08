export const WHATSAPP_CONNECTION_METHODS = ['MANUAL', 'EMBEDDED_SIGNUP'] as const;
export type WhatsAppConnectionMethod = (typeof WHATSAPP_CONNECTION_METHODS)[number];

export const WHATSAPP_CONNECTION_STATUSES = [
  'NOT_CONNECTED',
  'VERIFYING',
  'CONNECTED',
  'DEGRADED',
  'TOKEN_EXPIRED',
  'SUBSCRIPTION_FAILED',
  'DISCONNECTED',
  'ERROR',
] as const;
export type WhatsAppConnectionStatus = (typeof WHATSAPP_CONNECTION_STATUSES)[number];

export const WEBHOOK_SUBSCRIPTION_STATUSES = ['PENDING', 'ACTIVE', 'FAILED', 'REVOKED'] as const;
export type WebhookSubscriptionStatus = (typeof WEBHOOK_SUBSCRIPTION_STATUSES)[number];

/**
 * What the frontend is allowed to see. Never includes ciphertext, IVs, auth
 * tags, key versions, or any decrypted secret — the access token and webhook
 * verify token are represented only as booleans plus a masked hint.
 */
export interface WhatsAppConnectionSummary {
  id: string;
  connectionMethod: WhatsAppConnectionMethod;
  status: WhatsAppConnectionStatus;
  metaBusinessId: string | null;
  wabaId: string | null;
  phoneNumberId: string | null;
  displayPhoneNumber: string | null;
  verifiedDisplayName: string | null;
  qualityRating: string | null;
  hasAccessToken: boolean;
  maskedAccessTokenHint: string | null;
  tokenExpiresAt: string | null;
  webhookSubscriptionStatus: WebhookSubscriptionStatus;
  lastMetaApiSuccessAt: string | null;
  lastWebhookAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/** Builds a non-reversible display hint like "••••••••WXYZ" from a raw token. Never store this. */
export function maskToken(token: string): string {
  const visible = token.slice(-4);
  return `${'•'.repeat(8)}${visible}`;
}

/**
 * Response shape for GET /whatsapp/connection/embedded-signup. `appId` and
 * `configId` are Meta's own public, client-safe identifiers (required by the
 * Facebook JS SDK to launch the flow) — never a secret. `META_APP_SECRET`
 * never leaves the API. `hostedOnboardingUrl` is the fully-built Meta-hosted
 * Embedded Signup link (business.facebook.com/messaging/whatsapp/onboard) —
 * built entirely server-side from env vars so no Meta identifier is ever
 * hardcoded in frontend source.
 */
export interface EmbeddedSignupAvailability {
  available: boolean;
  message?: string;
  appId?: string;
  configId?: string;
  graphApiVersion?: string;
  hostedOnboardingUrl?: string;
}
