import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  createOutboundWebhookSchema,
  generateOutboundWebhookSecret,
  signOutboundWebhook,
  verifyOutboundWebhookSignature,
} from './outbound-webhooks';

const SECRET = 'whsec_test-secret-value';
const BODY = '{"version":"1","id":"e1","type":"message.received","createdAt":"2026-09-13T00:00:00.000Z","data":{}}';
const NOW = 1_789_000_000;

describe('outbound webhook signatures', () => {
  it('is v1=hex(HMAC-SHA256(secret, `${timestamp}.${rawBody}`)) — the documented algorithm', () => {
    const expected = createHmac('sha256', SECRET).update(`${NOW}.${BODY}`).digest('hex');
    expect(signOutboundWebhook(SECRET, NOW, BODY)).toBe(`v1=${expected}`);
  });

  it('verifies a correct signature and rejects a wrong secret, a changed body or a changed timestamp', () => {
    const signature = signOutboundWebhook(SECRET, NOW, BODY);
    const base = { secret: SECRET, rawBody: BODY, timestampHeader: String(NOW), signatureHeader: signature, nowSeconds: NOW };
    expect(verifyOutboundWebhookSignature(base)).toBe(true);
    expect(verifyOutboundWebhookSignature({ ...base, secret: 'whsec_other' })).toBe(false);
    expect(verifyOutboundWebhookSignature({ ...base, rawBody: BODY.replace('e1', 'e2') })).toBe(false);
    expect(verifyOutboundWebhookSignature({ ...base, timestampHeader: String(NOW + 1) })).toBe(false);
    // Re-serialized JSON is a different byte string.
    expect(verifyOutboundWebhookSignature({ ...base, rawBody: JSON.stringify(JSON.parse(BODY), null, 2) })).toBe(false);
  });

  it('rejects stale timestamps and malformed headers', () => {
    const old = NOW - 301;
    expect(
      verifyOutboundWebhookSignature({
        secret: SECRET,
        rawBody: BODY,
        timestampHeader: String(old),
        signatureHeader: signOutboundWebhook(SECRET, old, BODY),
        nowSeconds: NOW,
      }),
    ).toBe(false);
    for (const signatureHeader of [undefined, '', 'v0=abc', signOutboundWebhook(SECRET, NOW, BODY).slice(0, -2)]) {
      expect(
        verifyOutboundWebhookSignature({ secret: SECRET, rawBody: BODY, timestampHeader: String(NOW), signatureHeader, nowSeconds: NOW }),
      ).toBe(false);
    }
    expect(
      verifyOutboundWebhookSignature({
        secret: SECRET,
        rawBody: BODY,
        timestampHeader: 'not-a-number',
        signatureHeader: signOutboundWebhook(SECRET, NOW, BODY),
        nowSeconds: NOW,
      }),
    ).toBe(false);
  });

  it('accepts one matching signature among several', () => {
    const header = `v1=${'0'.repeat(64)} ${signOutboundWebhook(SECRET, NOW, BODY)}`;
    expect(
      verifyOutboundWebhookSignature({ secret: SECRET, rawBody: BODY, timestampHeader: String(NOW), signatureHeader: header, nowSeconds: NOW }),
    ).toBe(true);
  });

  it('generates distinct, prefixed, high-entropy secrets', () => {
    const a = generateOutboundWebhookSecret();
    const b = generateOutboundWebhookSecret();
    expect(a).toMatch(/^whsec_[A-Za-z0-9_-]{43}$/);
    expect(a).not.toBe(b);
  });

  it('accepts only known event types and deduplicates them', () => {
    expect(createOutboundWebhookSchema.safeParse({ url: 'https://x.example.com', events: ['message.nope'] }).success).toBe(false);
    expect(createOutboundWebhookSchema.safeParse({ url: 'https://x.example.com', events: ['webhook.test'] }).success).toBe(false);
    const parsed = createOutboundWebhookSchema.parse({
      url: 'https://x.example.com',
      events: ['message.read', 'message.read', 'message.received'],
    });
    expect(parsed.events).toEqual(['message.read', 'message.received']);
  });
});
