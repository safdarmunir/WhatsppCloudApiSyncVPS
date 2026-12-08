import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Verifies Meta's `X-Hub-Signature-256` header against the *exact,
 * unmodified* raw request body, using the platform's Meta App secret.
 * Never logs the secret, the signature, or the body. Returns false for any
 * malformed input rather than throwing, so callers can fail closed with a
 * single `if`.
 */
export function verifyMetaWebhookSignature(
  rawBody: Buffer | string,
  signatureHeader: string | undefined | null,
  appSecret: string,
): boolean {
  if (!signatureHeader || !appSecret) return false;

  const [scheme, providedHex] = signatureHeader.split('=');
  if (scheme !== 'sha256' || !providedHex) return false;

  const body = typeof rawBody === 'string' ? Buffer.from(rawBody, 'utf8') : rawBody;
  const expectedHex = createHmac('sha256', appSecret).update(body).digest('hex');

  let provided: Buffer;
  let expected: Buffer;
  try {
    provided = Buffer.from(providedHex, 'hex');
    expected = Buffer.from(expectedHex, 'hex');
  } catch {
    return false;
  }

  if (provided.length !== expected.length) return false;
  return timingSafeEqual(provided, expected);
}

/** Plain sha256 content digest of the raw body — the webhook-inbox dedup key. */
export function digestWebhookPayload(rawBody: Buffer | string): string {
  const body = typeof rawBody === 'string' ? Buffer.from(rawBody, 'utf8') : rawBody;
  return createHash('sha256').update(body).digest('hex');
}
