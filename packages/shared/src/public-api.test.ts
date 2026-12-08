import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  createApiKeySchema,
  generateApiKey,
  hashApiKey,
  IDEMPOTENCY_KEY_PATTERN,
  looksLikeApiKey,
  publicListContactsQuerySchema,
  publicSendTemplateSchema,
  publicSendTextSchema,
} from './public-api';

describe('public API keys', () => {
  it('generates prefixed 256-bit keys whose stored form is only a SHA-256 hash and a display prefix', () => {
    const a = generateApiKey();
    const b = generateApiKey();
    expect(a.key).toMatch(/^cv_live_[A-Za-z0-9_-]{43}$/);
    expect(a.key).not.toBe(b.key);
    expect(a.keyPrefix).toBe(a.key.slice(0, 16));
    expect(a.keyHash).toBe(createHash('sha256').update(a.key).digest('hex'));
    expect(hashApiKey(a.key)).toBe(a.keyHash);
    expect(a.keyHash).not.toContain(a.key.slice(8));
  });

  it('recognizes only well-formed keys', () => {
    expect(looksLikeApiKey(generateApiKey().key)).toBe(true);
    for (const value of ['', 'cv_live_', 'cv_test_' + 'a'.repeat(43), 'cv_live_' + 'a'.repeat(42), 'cv_live_' + 'a'.repeat(44), `cv_live_${'a'.repeat(42)}!`]) {
      expect(looksLikeApiKey(value), value).toBe(false);
    }
  });

  it('validates key creation: known scopes only, deduplicated, future expiry, no extra fields', () => {
    expect(createApiKeySchema.parse({ name: ' n8n ', scopes: ['messages:send', 'messages:send'] })).toEqual({ name: 'n8n', scopes: ['messages:send'] });
    for (const body of [
      { name: 'x', scopes: [] },
      { name: 'x', scopes: ['*'] },
      { name: 'x', scopes: ['contacts:read'], expiresAt: '2000-01-01T00:00:00Z' },
      { name: 'x', scopes: ['contacts:read'], companyId: 'c' },
    ]) {
      expect(createApiKeySchema.safeParse(body).success, JSON.stringify(body)).toBe(false);
    }
  });
});

describe('public API request contracts', () => {
  it('normalizes phone numbers with or without "+" and rejects unknown fields', () => {
    expect(publicSendTextSchema.parse({ to: '923001234567', text: ' hi ' })).toEqual({ to: '+923001234567', text: 'hi' });
    expect(publicSendTextSchema.parse({ to: '+92 300-123-4567', text: 'hi' }).to).toBe('+923001234567');
    for (const body of [
      { to: '0300123', text: 'hi' },
      { to: '923001234567', text: '' },
      { to: '923001234567', text: 'hi', organizationId: 'x' },
    ]) {
      expect(publicSendTextSchema.safeParse(body).success, JSON.stringify(body)).toBe(false);
    }
  });

  it('accepts only controlled template parameters, never raw Meta components', () => {
    const templateId = '1b671a64-40d5-491e-99b0-da01ff1f3341';
    expect(publicSendTemplateSchema.safeParse({ to: '923001234567', templateId, bodyParameters: ['Ada'] }).success).toBe(true);
    expect(publicSendTemplateSchema.safeParse({ to: '923001234567', templateId, components: [] }).success).toBe(false);
    expect(publicSendTemplateSchema.safeParse({ to: '923001234567', templateId: 'promo' }).success).toBe(false);
  });

  it('bounds page size', () => {
    expect(publicListContactsQuerySchema.parse({}).limit).toBe(25);
    expect(publicListContactsQuerySchema.safeParse({ limit: '100' }).success).toBe(true);
    expect(publicListContactsQuerySchema.safeParse({ limit: '101' }).success).toBe(false);
    expect(publicListContactsQuerySchema.safeParse({ limit: '0' }).success).toBe(false);
  });

  it('accepts visible-ASCII idempotency keys up to 255 characters', () => {
    expect(IDEMPOTENCY_KEY_PATTERN.test('3f0c8f2e-4b0e-4a6a-9f0e-3a7c2f1d9b11')).toBe(true);
    expect(IDEMPOTENCY_KEY_PATTERN.test('reply-evt_123:abc')).toBe(true);
    expect(IDEMPOTENCY_KEY_PATTERN.test('a'.repeat(256))).toBe(false);
    expect(IDEMPOTENCY_KEY_PATTERN.test('has space')).toBe(false);
    expect(IDEMPOTENCY_KEY_PATTERN.test('')).toBe(false);
  });
});
