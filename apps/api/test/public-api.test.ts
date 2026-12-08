import { execSync } from 'node:child_process';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import cookieParser from 'cookie-parser';
import { API_KEY_SCOPES, verifyOutboundWebhookSignature, type OutboundWebhookEnvelope } from '@cloudvision/shared';
import { AppModule } from '../src/app.module';
import { JsonLogger } from '../src/common/logging/json-logger';
import { createRequestLoggingMiddleware } from '../src/common/logging/request-logging.middleware';
import { META_GRAPH_CLIENT } from '../src/whatsapp/meta-graph-client';
import { PUBLIC_API_LIMITS, type PublicApiLimits } from '../src/public-api/api-usage.service';
import { API_KEY_LAST_USED_WRITE_INTERVAL_MS } from '../src/public-api/api-key.guard';
import { configureMetaWebhookIngress } from '../src/webhooks/meta-webhook-ingress';
import {
  createTestApp,
  getPrisma,
  grantPlan,
  loginAndGetCookie,
  seedOrgWithUser,
  seedSuperAdminUser,
  selectWorkspace,
  validSignupPayload,
  type PlanEntitlementOverrides,
} from './helpers';
import { FakeMetaGraphClient } from './fake-meta-graph-client';
import { closeWebhookQueue, deliverQueuedJobForBody, webhookQueue } from './webhook-queue-harness';
import {
  closeOutboundWebhookQueue,
  outboundWebhookQueue,
  startOutboundWebhookWorker,
  WebhookReceiver,
  type RunningOutboundWorker,
} from './outbound-webhook-harness';

const META_APP_SECRET = 'test-meta-app-secret';
const WAIT = { timeout: 15_000, interval: 50 };
const ALL_SCOPES = [...API_KEY_SCOPES];

function limits(overrides: Partial<PublicApiLimits> = {}): PublicApiLimits {
  return { requestsPerWindow: 10_000, windowSeconds: 3_600, failedAuthPerWindow: 10_000, namespace: `test-${randomUUID()}`, ...overrides };
}

function signMeta(body: string): string {
  return `sha256=${createHmac('sha256', META_APP_SECRET).update(body).digest('hex')}`;
}

function newWaId(): string {
  return `9230${randomUUID().replace(/\D/g, '').padEnd(8, '5').slice(0, 8)}`;
}

function inboundBody(phoneNumberId: string, waId: string, text: string): string {
  return JSON.stringify({
    object: 'whatsapp_business_account',
    entry: [
      {
        id: `waba-${randomUUID()}`,
        changes: [
          {
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              metadata: { display_phone_number: '15550000000', phone_number_id: phoneNumberId },
              contacts: [{ profile: { name: 'API Tester' }, wa_id: waId }],
              messages: [
                { from: waId, id: `wamid.${randomUUID()}`, timestamp: `${Math.floor(Date.now() / 1000)}`, type: 'text', text: { body: text } },
              ],
            },
          },
        ],
      },
    ],
  });
}

interface Workspace {
  userId: string;
  email: string;
  organizationId: string;
  companyId: string;
  cookie: string;
  phoneNumberId: string;
  connectionId: string;
}

describe('Public API v1, API keys and plan entitlements (Step 6)', () => {
  let app: INestApplication;
  let fakeMeta: FakeMetaGraphClient;
  let textSends: ReturnType<typeof vi.fn>;
  let templateSends: ReturnType<typeof vi.fn>;

  beforeAll(async () => {
    fakeMeta = new FakeMetaGraphClient();
    app = await createTestApp({ metaClient: fakeMeta, publicApiLimits: limits() });
    await webhookQueue().obliterate({ force: true });
  });

  beforeEach(() => {
    textSends = vi.fn(async () => ({ metaMessageId: `wamid.api-${randomUUID()}` }));
    templateSends = vi.fn(async () => ({ metaMessageId: `wamid.tpl-${randomUUID()}` }));
    vi.spyOn(fakeMeta, 'sendTextMessage').mockImplementation(textSends as never);
    vi.spyOn(fakeMeta, 'sendTemplateMessage').mockImplementation(templateSends as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await webhookQueue().obliterate({ force: true });
    await closeWebhookQueue();
    await app.close();
  });

  // --- helpers --------------------------------------------------------------

  const prisma = () => getPrisma(app);
  const http = (target: INestApplication = app) => request(target.getHttpServer());

  async function workspace(entitlements: PlanEntitlementOverrides = {}, target: INestApplication = app): Promise<Workspace> {
    const member = await seedOrgWithUser(getPrisma(target), 'COMPANY_ADMIN');
    await grantPlan(getPrisma(target), member, entitlements);
    const cookie = await loginAndGetCookie(target, member.email);
    await selectWorkspace(target, cookie, member.organizationId, member.companyId);
    const phoneNumberId = randomUUID().replace(/\D/g, '').padEnd(15, '3').slice(0, 15);
    const wabaId = `waba${phoneNumberId}`.slice(0, 15);
    fakeMeta.registerWaba(wabaId, [phoneNumberId]);
    const res = await http(target)
      .post('/whatsapp/connection/manual')
      .set('Cookie', cookie)
      .send({ phoneNumberId, wabaId, accessToken: `EAAG${'x'.repeat(40)}`, webhookVerifyToken: 'a-verify-token-value' });
    if (res.status !== 200) throw new Error(`connect failed: ${res.status} ${JSON.stringify(res.body)}`);
    const connection = await getPrisma(target).whatsAppConnection.findFirstOrThrow({ where: { companyId: member.companyId } });
    return { ...member, cookie, phoneNumberId, connectionId: connection.id };
  }

  async function createKey(ws: Workspace, scopes: string[] = ALL_SCOPES, extra: Record<string, unknown> = {}) {
    const res = await http().post('/api-keys').set('Cookie', ws.cookie).send({ name: `key-${randomUUID().slice(0, 6)}`, scopes, ...extra });
    if (res.status !== 201) throw new Error(`create key failed: ${res.status} ${JSON.stringify(res.body)}`);
    return { id: res.body.apiKey.id as string, key: res.body.key as string, body: res.body };
  }

  /** Stores an inbound message (opens the 24h window) through the real Meta webhook path. */
  async function inbound(ws: Workspace, waId: string, text = 'hello'): Promise<void> {
    const body = inboundBody(ws.phoneNumberId, waId, text);
    const res = await http().post('/webhooks/meta/whatsapp').set('content-type', 'application/json').set('x-hub-signature-256', signMeta(body)).send(body);
    expect(res.status).toBe(200);
    await deliverQueuedJobForBody(app, body);
  }

  function sendText(key: string, body: Record<string, unknown>, idempotencyKey?: string, target: INestApplication = app) {
    const req = http(target).post('/v1/messages/text').set('authorization', `Bearer ${key}`);
    if (idempotencyKey) req.set('idempotency-key', idempotencyKey);
    return req.send(body);
  }

  function getV1(key: string, pathAndQuery: string, target: INestApplication = app) {
    return http(target).get(`/v1/${pathAndQuery}`).set('authorization', `Bearer ${key}`);
  }

  async function approvedTemplate(ws: Workspace, status = 'APPROVED', bodyText = 'Hello {{1}}') {
    return prisma().whatsAppTemplate.create({
      data: {
        organizationId: ws.organizationId,
        companyId: ws.companyId,
        connectionId: ws.connectionId,
        name: `promo_${randomUUID().replace(/-/g, '').slice(0, 10)}`,
        language: 'en_US',
        status: status as never,
        components: [{ type: 'BODY', text: bodyText }],
        lastSyncedAt: new Date(),
      },
    });
  }

  // --- API key management -----------------------------------------------------

  describe('API key management', () => {
    it('creates a key, returns the full key exactly once and stores only its hash', async () => {
      const ws = await workspace();
      const res = await http()
        .post('/api-keys')
        .set('Cookie', ws.cookie)
        .send({ name: 'n8n production', scopes: ['messages:send', 'contacts:read', 'messages:send'] });
      expect(res.status).toBe(201);
      const key: string = res.body.key;
      expect(key).toMatch(/^cv_live_[A-Za-z0-9_-]{43}$/);
      expect(res.body.apiKey).toMatchObject({
        name: 'n8n production',
        prefix: key.slice(0, 16),
        scopes: ['messages:send', 'contacts:read'],
        status: 'active',
        lastUsedAt: null,
      });
      expect(Object.keys(res.body.apiKey)).not.toEqual(expect.arrayContaining(['key', 'keyHash', 'hash']));

      const row = await prisma().apiKey.findUniqueOrThrow({ where: { id: res.body.apiKey.id } });
      expect(row.keyHash).toBe(createHash('sha256').update(key).digest('hex'));
      expect(JSON.stringify(row)).not.toContain(key);
      expect(JSON.stringify(row)).not.toContain(key.slice(16));

      const list = await http().get('/api-keys').set('Cookie', ws.cookie);
      const detail = await http().get(`/api-keys/${row.id}`).set('Cookie', ws.cookie);
      for (const body of [list.body, detail.body]) {
        const text = JSON.stringify(body);
        expect(text).not.toContain(key.slice(16));
        expect(text).not.toContain(row.keyHash);
        expect(text).not.toMatch(/keyHash|key_hash/);
      }
      expect(list.body.apiKeys.map((k: { id: string }) => k.id)).toEqual([row.id]);

      const audit = await prisma().auditEvent.findMany({ where: { companyId: ws.companyId, entityType: 'api_key' } });
      expect(audit.map((event) => event.action)).toEqual(['api_key.created']);
      expect(JSON.stringify(audit)).not.toContain(key.slice(16));
    });

    it('validates input and requires api_keys:manage', async () => {
      const ws = await workspace();
      for (const body of [
        { name: 'x', scopes: [] },
        { name: 'x', scopes: ['admin:everything'] },
        { name: '', scopes: ['contacts:read'] },
        { name: 'x', scopes: ['contacts:read'], expiresAt: '2001-01-01T00:00:00Z' },
        { name: 'x', scopes: ['contacts:read'], organizationId: randomUUID() },
      ]) {
        expect((await http().post('/api-keys').set('Cookie', ws.cookie).send(body)).status, JSON.stringify(body)).toBe(400);
      }
      for (const role of ['AGENT', 'MANAGER', 'VIEWER'] as const) {
        const member = await seedOrgWithUser(prisma(), role);
        await grantPlan(prisma(), member);
        const cookie = await loginAndGetCookie(app, member.email);
        await selectWorkspace(app, cookie, member.organizationId, member.companyId);
        const create = await http().post('/api-keys').set('Cookie', cookie).send({ name: 'x', scopes: ['contacts:read'] });
        const list = await http().get('/api-keys').set('Cookie', cookie);
        expect([create.status, list.status], role).toEqual([403, 403]);
      }
    });

    it('revokes, disables, re-scopes and rotates keys, and audits each change', async () => {
      const ws = await workspace();
      const a = await createKey(ws, ['contacts:read']);
      expect((await getV1(a.key, 'contacts')).status).toBe(200);

      const rescoped = await http().patch(`/api-keys/${a.id}`).set('Cookie', ws.cookie).send({ scopes: ['conversations:read'] });
      expect(rescoped.body.apiKey.scopes).toEqual(['conversations:read']);
      expect((await getV1(a.key, 'contacts')).status).toBe(403);
      expect((await getV1(a.key, 'conversations')).status).toBe(200);

      const rotated = await http().post(`/api-keys/${a.id}/rotate`).set('Cookie', ws.cookie);
      expect(rotated.status).toBe(200);
      const newKey: string = rotated.body.key;
      expect(newKey).not.toBe(a.key);
      expect(rotated.body.apiKey).toMatchObject({ id: a.id, scopes: ['conversations:read'], prefix: newKey.slice(0, 16) });
      expect((await getV1(a.key, 'conversations')).status).toBe(401);
      expect((await getV1(newKey, 'conversations')).status).toBe(200);

      expect((await http().patch(`/api-keys/${a.id}`).set('Cookie', ws.cookie).send({ isActive: false })).body.apiKey.status).toBe('disabled');
      expect((await getV1(newKey, 'conversations')).status).toBe(401);
      expect((await http().patch(`/api-keys/${a.id}`).set('Cookie', ws.cookie).send({ isActive: true })).body.apiKey.status).toBe('active');
      expect((await getV1(newKey, 'conversations')).status).toBe(200);

      const revoked = await http().post(`/api-keys/${a.id}/revoke`).set('Cookie', ws.cookie);
      expect(revoked.body.apiKey.status).toBe('revoked');
      expect((await getV1(newKey, 'conversations')).status).toBe(401);
      expect((await http().patch(`/api-keys/${a.id}`).set('Cookie', ws.cookie).send({ isActive: true })).status).toBe(409);
      expect((await http().post(`/api-keys/${a.id}/rotate`).set('Cookie', ws.cookie)).status).toBe(409);

      const actions = (
        await prisma().auditEvent.findMany({ where: { companyId: ws.companyId, entityType: 'api_key' }, orderBy: { occurredAt: 'asc' } })
      ).map((event) => event.action);
      expect(actions).toEqual([
        'api_key.created',
        'api_key.updated',
        'api_key.rotated',
        'api_key.updated',
        'api_key.updated',
        'api_key.revoked',
      ]);
      const scopeChange = await prisma().auditEvent.findFirstOrThrow({ where: { companyId: ws.companyId, action: 'api_key.updated' }, orderBy: { occurredAt: 'asc' } });
      expect(scopeChange.metadata).toMatchObject({ scopesBefore: ['contacts:read'], scopesAfter: ['conversations:read'] });
    });

    it("tenant A can never see or change tenant B's keys", async () => {
      const a = await workspace();
      const b = await workspace();
      const bKey = await createKey(b);
      for (const res of await Promise.all([
        http().get(`/api-keys/${bKey.id}`).set('Cookie', a.cookie),
        http().patch(`/api-keys/${bKey.id}`).set('Cookie', a.cookie).send({ isActive: false }),
        http().post(`/api-keys/${bKey.id}/revoke`).set('Cookie', a.cookie),
        http().post(`/api-keys/${bKey.id}/rotate`).set('Cookie', a.cookie),
      ])) {
        expect(res.status).toBe(404);
      }
      expect((await http().get('/api-keys').set('Cookie', a.cookie)).body.apiKeys).toEqual([]);
      expect((await getV1(bKey.key, 'contacts')).status).toBe(200);
    });

    it('reports plan entitlements and usage', async () => {
      const ws = await workspace({ monthlyApiRequestLimit: 500, webhookSubscriptionLimit: 3 });
      const { key } = await createKey(ws);
      await getV1(key, 'contacts');
      await getV1(key, 'conversations');
      const res = await http().get('/api-keys/usage').set('Cookie', ws.cookie);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        subscriptionStatus: 'ACTIVE',
        api: { enabled: true, monthlyRequestLimit: 500, requestsThisPeriod: 2 },
        webhooks: { enabled: true, subscriptionLimit: 3, subscriptionsConfigured: 0 },
      });
    });
  });

  // --- authentication & authorization --------------------------------------------

  describe('API key authentication', () => {
    it('rejects missing, malformed, random, expired, disabled and revoked keys with one indistinguishable 401', async () => {
      const ws = await workspace();
      const expired = await createKey(ws, ALL_SCOPES, { expiresAt: new Date(Date.now() + 3_600_000).toISOString() });
      await prisma().apiKey.update({ where: { id: expired.id }, data: { expiresAt: new Date(Date.now() - 1_000) } });
      const disabled = await createKey(ws);
      await http().patch(`/api-keys/${disabled.id}`).set('Cookie', ws.cookie).send({ isActive: false });
      const revoked = await createKey(ws);
      await http().post(`/api-keys/${revoked.id}/revoke`).set('Cookie', ws.cookie);

      const bodies: unknown[] = [];
      const attempts = [
        http().get('/v1/contacts'),
        http().get('/v1/contacts').set('authorization', 'Basic abc'),
        http().get('/v1/contacts').set('authorization', 'Bearer '),
        http().get('/v1/contacts').set('authorization', 'Bearer cv_live_short'),
        http().get('/v1/contacts').set('authorization', `Bearer cv_live_${'A'.repeat(43)}`),
        http().get('/v1/contacts').set('authorization', `Bearer ${expired.key}`),
        http().get('/v1/contacts').set('authorization', `Bearer ${disabled.key}`),
        http().get('/v1/contacts').set('authorization', `Bearer ${revoked.key}`),
        http().get('/v1/contacts').set('authorization', `bearer ${disabled.key}`),
        // A session cookie is not an API credential.
        http().get('/v1/contacts').set('Cookie', ws.cookie),
      ];
      for (const res of await Promise.all(attempts)) {
        expect(res.status).toBe(401);
        bodies.push(res.body);
      }
      expect(new Set(bodies.map((body) => JSON.stringify(body))).size).toBe(1);
      expect(bodies[0]).toEqual({ error: { code: 'invalid_api_key', message: 'A valid API key is required.' } });
      expect(JSON.stringify(bodies)).not.toContain(expired.key);

      // An API key is not a session credential either.
      const valid = await createKey(ws);
      expect((await http().get('/api-keys').set('authorization', `Bearer ${valid.key}`)).status).toBe(401);
      // Keys are never read from the query string.
      expect((await http().get(`/v1/contacts?api_key=${valid.key}`)).status).toBe(401);
    });

    it('requires the route scope', async () => {
      const ws = await workspace();
      const readOnly = await createKey(ws, ['contacts:read']);
      const res = await sendText(readOnly.key, { to: newWaId(), text: 'hi' });
      expect(res.status).toBe(403);
      expect(res.body.error).toMatchObject({ code: 'insufficient_scope' });
      expect((await getV1(readOnly.key, 'conversations')).body.error.code).toBe('insufficient_scope');
      expect(
        (await http().post('/v1/messages/template').set('authorization', `Bearer ${readOnly.key}`).send({})).body.error.code,
      ).toBe('insufficient_scope');
      expect(textSends).not.toHaveBeenCalled();
    });

    it('enforces the plan: API-disabled plans cannot create or use keys; suspended or unapproved workspaces cannot use them', async () => {
      const disabledPlan = await workspace({ apiAccessEnabled: false });
      const denied = await http().post('/api-keys').set('Cookie', disabledPlan.cookie).send({ name: 'x', scopes: ['contacts:read'] });
      expect(denied.status).toBe(403);
      expect(denied.body.code).toBe('api_access_not_in_plan');

      const ws = await workspace();
      const { key } = await createKey(ws);
      expect((await getV1(key, 'contacts')).status).toBe(200);

      // Downgrade to a plan without API access: the existing key stops working.
      await grantPlan(prisma(), ws, { apiAccessEnabled: false });
      const downgraded = await getV1(key, 'contacts');
      expect(downgraded.status).toBe(403);
      expect(downgraded.body.error.code).toBe('api_access_not_in_plan');

      for (const status of ['SUSPENDED', 'CANCELLED', 'PENDING_APPROVAL', 'REJECTED'] as const) {
        await grantPlan(prisma(), ws, {}, status);
        const res = await getV1(key, 'contacts');
        expect(res.status, status).toBe(403);
        expect(res.body.error.code, status).toBe('workspace_not_active');
      }
      await prisma().workspaceSubscription.delete({ where: { organizationId_companyId: { organizationId: ws.organizationId, companyId: ws.companyId } } });
      expect((await getV1(key, 'contacts')).body.error.code).toBe('workspace_not_active');

      // Grace state keeps working; re-activation restores access.
      await grantPlan(prisma(), ws, {}, 'PAST_DUE');
      expect((await getV1(key, 'contacts')).status).toBe(200);
    });

    it('throttles repeated failed authentication (brute force) without touching valid traffic on other addresses', async () => {
      const bruteApp = await createTestApp({ metaClient: fakeMeta, publicApiLimits: limits({ failedAuthPerWindow: 5 }) });
      try {
        const statuses: number[] = [];
        for (let i = 0; i < 7; i += 1) {
          statuses.push((await http(bruteApp).get('/v1/contacts').set('authorization', `Bearer cv_live_${randomUUID().replace(/-/g, '').padEnd(43, 'x')}`)).status);
        }
        expect(statuses).toEqual([401, 401, 401, 401, 401, 429, 429]);
        const blocked = await http(bruteApp).get('/v1/contacts').set('authorization', 'Bearer nope');
        expect(blocked.body.error.code).toBe('too_many_failed_attempts');
        expect(blocked.headers['retry-after']).toBeTruthy();
      } finally {
        await bruteApp.close();
      }
    });

    it('writes lastUsedAt at most once per interval, not on every request', async () => {
      const ws = await workspace();
      const { id, key } = await createKey(ws, ['contacts:read']);

      await getV1(key, 'contacts');
      const afterFirst = await prisma().apiKey.findUniqueOrThrow({ where: { id } });
      expect(afterFirst.lastUsedAt).toBeTruthy();
      for (let i = 0; i < 5; i += 1) expect((await getV1(key, 'contacts')).status).toBe(200);
      const afterMore = await prisma().apiKey.findUniqueOrThrow({ where: { id } });
      expect(afterMore.lastUsedAt).toEqual(afterFirst.lastUsedAt);
      // updatedAt is maintained on every write to the row: unchanged means no write at all.
      expect(afterMore.updatedAt).toEqual(afterFirst.updatedAt);

      await prisma().apiKey.update({ where: { id }, data: { lastUsedAt: new Date(Date.now() - API_KEY_LAST_USED_WRITE_INTERVAL_MS - 5_000) } });
      await getV1(key, 'contacts');
      const refreshed = (await prisma().apiKey.findUniqueOrThrow({ where: { id } })).lastUsedAt!;
      expect(Date.now() - refreshed.getTime()).toBeLessThan(5_000);
    });
  });

  // --- rate limits & plan usage ----------------------------------------------------

  describe('rate limits and usage accounting', () => {
    it('enforces the plan monthly request allowance atomically, with quota headers', async () => {
      const ws = await workspace({ monthlyApiRequestLimit: 3 });
      const { key } = await createKey(ws, ['contacts:read']);
      const results = await Promise.all(Array.from({ length: 6 }, () => getV1(key, 'contacts')));
      const statuses = results.map((res) => res.status).sort();
      expect(statuses).toEqual([200, 200, 200, 429, 429, 429]);
      const rejected = results.find((res) => res.status === 429)!;
      expect(rejected.body.error.code).toBe('monthly_quota_exceeded');
      expect(rejected.headers['x-monthly-quota-limit']).toBe('3');
      expect(rejected.headers['x-monthly-quota-remaining']).toBe('0');
      const now = new Date();
      expect(Number(rejected.headers['x-monthly-quota-reset'])).toBe(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1) / 1000);
      const usage = await prisma().apiUsagePeriod.findFirstOrThrow({ where: { companyId: ws.companyId } });
      expect(usage.requestCount).toBe(3);
    });

    it('enforces the per-key short window in Redis across separate API instances', async () => {
      const shared = limits({ requestsPerWindow: 3 });
      const instanceA = await createTestApp({ metaClient: fakeMeta, publicApiLimits: shared });
      const instanceB = await createTestApp({ metaClient: fakeMeta, publicApiLimits: shared });
      try {
        const ws = await workspace();
        const { key } = await createKey(ws, ['contacts:read']);
        const other = await createKey(ws, ['contacts:read']);
        const sequence = [instanceA, instanceB, instanceA, instanceB];
        const statuses: number[] = [];
        let last;
        for (const target of sequence) {
          last = await getV1(key, 'contacts', target);
          statuses.push(last.status);
        }
        expect(statuses).toEqual([200, 200, 200, 429]);
        expect(last!.body.error.code).toBe('rate_limited');
        expect(last!.headers['x-ratelimit-limit']).toBe('3');
        expect(last!.headers['x-ratelimit-remaining']).toBe('0');
        expect(last!.headers['retry-after']).toBeTruthy();
        // Per key, not per IP or tenant: another key from the same address is unaffected.
        expect((await getV1(other.key, 'contacts', instanceB)).status).toBe(200);
      } finally {
        await instanceA.close();
        await instanceB.close();
      }
    });
  });

  // --- sending ------------------------------------------------------------------------

  describe('POST /v1/messages/text', () => {
    it('sends through the existing send path and returns a stable message DTO', async () => {
      const ws = await workspace();
      const waId = newWaId();
      await inbound(ws, waId);
      const { key } = await createKey(ws, ['messages:send']);

      const res = await sendText(key, { to: waId, text: 'Our price is 100' });
      expect(res.status).toBe(200);
      expect(textSends).toHaveBeenCalledTimes(1);
      expect(textSends.mock.calls[0]!.slice(2)).toEqual([waId, 'Our price is 100']);
      expect(Object.keys(res.body.data).sort()).toEqual(
        ['contactId', 'conversationId', 'createdAt', 'direction', 'errorMessage', 'id', 'providerMessageId', 'sentAt', 'status', 'templateId', 'text', 'to', 'type'].sort(),
      );
      expect(res.body.data).toMatchObject({ status: 'SENT', direction: 'OUTBOUND', type: 'TEXT', to: `+${waId}`, text: 'Our price is 100' });
      const message = await prisma().message.findUniqueOrThrow({ where: { id: res.body.data.id } });
      expect(message).toMatchObject({ companyId: ws.companyId, createdByUserId: null, status: 'SENT', source: 'PUBLIC_API' });
    });

    it('still enforces the 24-hour customer-service window', async () => {
      const ws = await workspace();
      const { key } = await createKey(ws, ['messages:send']);
      const res = await sendText(key, { to: `+${newWaId()}`, text: 'unsolicited' });
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe('customer_service_window_closed');
      expect(textSends).not.toHaveBeenCalled();
    });

    it('Idempotency-Key: a retry never sends twice; a different payload under the same key is rejected', async () => {
      const ws = await workspace();
      const waId = newWaId();
      await inbound(ws, waId);
      const { key } = await createKey(ws, ['messages:send']);
      const idem = randomUUID();

      const first = await sendText(key, { to: waId, text: 'once' }, idem);
      const retry = await sendText(key, { to: `+${waId}`, text: '  once ' }, idem); // same after normalization
      expect([first.status, retry.status]).toEqual([200, 200]);
      expect(retry.headers['idempotent-replayed']).toBe('true');
      expect(first.headers['idempotent-replayed']).toBeUndefined();
      expect(retry.body.data.id).toBe(first.body.data.id);
      expect(textSends).toHaveBeenCalledTimes(1);

      const mismatch = await sendText(key, { to: waId, text: 'something else' }, idem);
      expect(mismatch.status).toBe(409);
      expect(mismatch.body.error.code).toBe('idempotency_key_reused');
      expect(textSends).toHaveBeenCalledTimes(1);

      // Concurrent duplicates also send once.
      const concurrentKey = randomUUID();
      const results = await Promise.all(Array.from({ length: 4 }, () => sendText(key, { to: waId, text: 'burst' }, concurrentKey)));
      expect(results.map((r) => r.status)).toEqual([200, 200, 200, 200]);
      expect(new Set(results.map((r) => r.body.data.id)).size).toBe(1);
      expect(textSends).toHaveBeenCalledTimes(2);

      expect((await sendText(key, { to: waId, text: 'x' }, 'bad key with spaces')).body.error.code).toBe('invalid_idempotency_key');
      expect(await prisma().apiIdempotencyKey.count({ where: { companyId: ws.companyId } })).toBe(2);
    });

    it('a failed Meta send is recorded once and replays as the same failure', async () => {
      const ws = await workspace();
      const waId = newWaId();
      await inbound(ws, waId);
      const { key } = await createKey(ws, ['messages:send']);
      textSends.mockRejectedValueOnce(new Error('meta down'));
      const idem = randomUUID();
      const first = await sendText(key, { to: waId, text: 'fails' }, idem);
      const again = await sendText(key, { to: waId, text: 'fails' }, idem);
      expect([first.status, again.status]).toEqual([422, 422]);
      expect(first.body.error.code).toBe('send_failed');
      expect(again.body.error.details.messageId).toBe(first.body.error.details.messageId);
      expect(textSends).toHaveBeenCalledTimes(1);
    });

    it('cannot be pointed at another tenant: tenant fields are rejected and ignored', async () => {
      const a = await workspace();
      const b = await workspace();
      const waId = newWaId();
      await inbound(b, waId);
      const aKey = await createKey(a, ALL_SCOPES);

      const smuggled = await sendText(aKey.key, { to: waId, text: 'escape', organizationId: b.organizationId, companyId: b.companyId });
      expect(smuggled.status).toBe(400);
      expect(smuggled.body.error.code).toBe('validation_error');

      // Headers cannot select a tenant: A has no window with this contact, so this fails in A's workspace.
      const viaHeaders = await sendText(aKey.key, { to: waId, text: 'escape' })
        .set('x-organization-id', b.organizationId)
        .set('x-company-id', b.companyId);
      expect(viaHeaders.body.error?.code).toBe('customer_service_window_closed');
      expect(textSends).not.toHaveBeenCalled();
      expect(await prisma().message.count({ where: { companyId: b.companyId, direction: 'OUTBOUND' } })).toBe(0);
      expect((await getV1(aKey.key, `contacts?companyId=${b.companyId}`)).status).toBe(400);
    });
  });

  describe('POST /v1/messages/template', () => {
    it('sends an approved template of the key’s own workspace', async () => {
      const ws = await workspace();
      const template = await approvedTemplate(ws);
      const { key } = await createKey(ws, ['templates:send']);
      const waId = newWaId(); // no open window needed for templates
      const res = await http()
        .post('/v1/messages/template')
        .set('authorization', `Bearer ${key}`)
        .set('idempotency-key', randomUUID())
        .send({ to: waId, templateId: template.id, bodyParameters: ['Ada'] });
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ type: 'TEMPLATE', status: 'SENT', templateId: template.id, to: `+${waId}` });
      expect(templateSends).toHaveBeenCalledTimes(1);
      expect((await prisma().message.findUniqueOrThrow({ where: { id: res.body.data.id } })).source).toBe('PUBLIC_API');
      expect(templateSends.mock.calls[0]![2]).toMatchObject({ to: waId, templateName: template.name, language: 'en_US' });
    });

    it('rejects foreign-tenant, unapproved and wrongly-parameterized templates without sending', async () => {
      const a = await workspace();
      const b = await workspace();
      const foreign = await approvedTemplate(b);
      const pending = await approvedTemplate(a, 'PENDING');
      const good = await approvedTemplate(a);
      const { key } = await createKey(a, ['templates:send']);
      const send = (body: Record<string, unknown>) => http().post('/v1/messages/template').set('authorization', `Bearer ${key}`).send(body);

      const foreignRes = await send({ to: newWaId(), templateId: foreign.id, bodyParameters: ['x'] });
      expect(foreignRes.status).toBe(404);
      expect(foreignRes.body.error.code).toBe('template_not_found');
      const pendingRes = await send({ to: newWaId(), templateId: pending.id, bodyParameters: ['x'] });
      expect(pendingRes.status).toBe(422);
      expect(pendingRes.body.error.code).toBe('template_not_approved');
      const paramsRes = await send({ to: newWaId(), templateId: good.id, bodyParameters: [] });
      expect(paramsRes.status).toBe(422);
      expect(paramsRes.body.error.code).toBe('invalid_template_parameters');
      const rawPayload = await send({ to: newWaId(), templateId: good.id, components: [{ type: 'body' }] });
      expect(rawPayload.body.error.code).toBe('validation_error');
      expect(templateSends).not.toHaveBeenCalled();
    });
  });

  // --- directory -----------------------------------------------------------------------

  describe('GET /v1/contacts and /v1/conversations', () => {
    it('lists only the key’s own contacts with stable cursor pagination', async () => {
      const a = await workspace();
      const b = await workspace();
      const aWaIds = Array.from({ length: 5 }, () => newWaId());
      // One statement: identical created_at for every row, so ordering relies on the id tiebreak.
      await prisma().contact.createMany({ data: aWaIds.map((waId) => ({ organizationId: a.organizationId, companyId: a.companyId, waId, notes: 'internal note' })) });
      await prisma().contact.create({ data: { organizationId: b.organizationId, companyId: b.companyId, waId: newWaId() } });
      const { key } = await createKey(a, ['contacts:read']);

      const seen: string[] = [];
      let cursor: string | null = null;
      let pages = 0;
      do {
        const res = await getV1(key, `contacts?limit=2${cursor ? `&cursor=${cursor}` : ''}`);
        expect(res.status).toBe(200);
        expect(res.body.data.length).toBeLessThanOrEqual(2);
        for (const contact of res.body.data) {
          expect(Object.keys(contact).sort()).toEqual(['city', 'companyName', 'createdAt', 'email', 'id', 'lastMessageAt', 'name', 'phone', 'tags', 'updatedAt', 'waId'].sort());
          seen.push(contact.waId);
        }
        cursor = res.body.pagination.nextCursor;
        expect(res.body.pagination.hasMore).toBe(cursor !== null);
        pages += 1;
      } while (cursor);
      expect(pages).toBe(3);
      expect(seen.sort()).toEqual([...aWaIds].sort());

      const byPhone = await getV1(key, `contacts?phone=%2B${aWaIds[2]}`);
      expect(byPhone.body.data.map((c: { waId: string }) => c.waId)).toEqual([aWaIds[2]]);
      expect((await getV1(key, 'contacts?limit=101')).status).toBe(400);
      expect((await getV1(key, 'contacts?cursor=not-a-cursor')).body.error.code).toBe('invalid_cursor');
      expect(JSON.stringify((await getV1(key, 'contacts')).body)).not.toContain('internal note');
    });

    it('lists only the key’s own conversations, paginated, without message history', async () => {
      const a = await workspace();
      const b = await workspace();
      for (let i = 0; i < 3; i += 1) await inbound(a, newWaId(), `a-${i}`);
      await inbound(b, newWaId(), 'b-only');
      const { key } = await createKey(a, ['conversations:read']);

      const first = await getV1(key, 'conversations?limit=2');
      const second = await getV1(key, `conversations?limit=2&cursor=${first.body.pagination.nextCursor}`);
      expect(first.body.data).toHaveLength(2);
      expect(second.body.data).toHaveLength(1);
      expect(second.body.pagination).toEqual({ limit: 2, hasMore: false, nextCursor: null });
      const all = [...first.body.data, ...second.body.data];
      const ids = await prisma().conversation.findMany({ where: { companyId: a.companyId }, select: { id: true } });
      expect(all.map((c: { id: string }) => c.id).sort()).toEqual(ids.map((c) => c.id).sort());
      expect(all[0]).toMatchObject({ status: 'open', unreadCount: 1, archived: false, customerServiceWindow: { open: true } });
      expect(Object.keys(all[0])).not.toEqual(expect.arrayContaining(['messages', 'assignedToUserId', 'connectionId']));
      expect((await getV1(key, 'conversations?status=closed')).body.data).toEqual([]);
    });
  });

  // --- logging ----------------------------------------------------------------------------

  it('never writes an API key (valid or invalid) to the logs', async () => {
    const logger = new JsonLogger({ service: 'api', level: 'log', json: true });
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(META_GRAPH_CLIENT)
      .useValue(fakeMeta)
      .overrideProvider(PUBLIC_API_LIMITS)
      .useValue(limits())
      .compile();
    const loggedApp = moduleRef.createNestApplication({ rawBody: true, logger });
    loggedApp.use(cookieParser());
    loggedApp.use(createRequestLoggingMiddleware(logger));
    configureMetaWebhookIngress(loggedApp);
    await loggedApp.init();

    const ws = await workspace();
    const { key } = await createKey(ws, ['contacts:read', 'messages:send']);
    const bogus = `cv_live_${'Z'.repeat(43)}`;
    const written: string[] = [];
    const capture = (chunk: unknown) => {
      written.push(String(chunk));
      return true;
    };
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(capture);
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(capture);
    try {
      await request(loggedApp.getHttpServer()).get('/v1/contacts').set('authorization', `Bearer ${key}`);
      await request(loggedApp.getHttpServer()).get('/v1/contacts').set('authorization', `Bearer ${bogus}`);
      await request(loggedApp.getHttpServer()).post('/v1/messages/text').set('authorization', `Bearer ${key}`).send({ to: 'x' });
      await new Promise((resolve) => setImmediate(resolve));
    } finally {
      out.mockRestore();
      err.mockRestore();
      await loggedApp.close();
    }
    const output = written.join('\n');
    expect(output).toContain('/v1/contacts');
    expect(output).not.toContain(key);
    expect(output).not.toContain(key.slice(16));
    expect(output).not.toContain(bogus);
    expect(output.toLowerCase()).not.toContain('authorization');
  });

  // --- n8n-style end to end ------------------------------------------------------------------

  describe('n8n workflow simulation: message.received webhook -> IF text == "price" -> POST /v1/messages/text', () => {
    let receiver: WebhookReceiver;
    const workers: RunningOutboundWorker[] = [];

    beforeAll(async () => {
      receiver = new WebhookReceiver();
      await receiver.start();
      await outboundWebhookQueue().obliterate({ force: true });
    });

    afterEach(async () => {
      while (workers.length > 0) await workers.pop()!.close();
    });

    afterAll(async () => {
      await outboundWebhookQueue().obliterate({ force: true });
      await closeOutboundWebhookQueue();
      await receiver.stop();
    });

    /** The "n8n" side: verify the webhook, branch on the text, call the public API with the event id as Idempotency-Key. */
    async function n8nExecution(delivery: { rawBody: string; headers: Record<string, unknown> }, secret: string, apiKey: string) {
      expect(
        verifyOutboundWebhookSignature({
          secret,
          rawBody: delivery.rawBody,
          timestampHeader: delivery.headers['x-cloudvision-timestamp'] as string,
          signatureHeader: delivery.headers['x-cloudvision-signature'] as string,
        }),
      ).toBe(true);
      const event = JSON.parse(delivery.rawBody) as OutboundWebhookEnvelope<Record<string, any>>;
      if (event.type !== 'message.received' || event.data.message.text?.trim().toLowerCase() !== 'price') return null;
      return http()
        .post('/v1/messages/text')
        .set('authorization', `Bearer ${apiKey}`)
        .set('idempotency-key', `reply-${event.id}`)
        .send({ to: event.data.message.contact.phone, text: 'Our price is PKR 7,500/month.' });
    }

    it('replies exactly once, even when the n8n execution runs twice; revoked keys and API-less plans fail', async () => {
      const ws = await workspace();
      const hook = await http().post('/outbound-webhooks').set('Cookie', ws.cookie).send({ url: receiver.url('/n8n/cloudvision'), events: ['message.received'] });
      expect(hook.status).toBe(201);
      const { id: keyId, key } = await createKey(ws, ['messages:send']);
      workers.push(await startOutboundWebhookWorker(app));

      const waId = newWaId();
      await inbound(ws, waId, 'price');
      await vi.waitFor(() => expect(receiver.at('/n8n/cloudvision')).toHaveLength(1), WAIT);
      const delivery = receiver.at('/n8n/cloudvision')[0]!;

      const first = await n8nExecution(delivery, hook.body.secret, key);
      const duplicate = await n8nExecution(delivery, hook.body.secret, key);
      expect([first!.status, duplicate!.status]).toEqual([200, 200]);
      expect(duplicate!.headers['idempotent-replayed']).toBe('true');
      expect(duplicate!.body.data.id).toBe(first!.body.data.id);
      expect(textSends).toHaveBeenCalledTimes(1);
      expect(textSends.mock.calls[0]!.slice(2)).toEqual([waId, 'Our price is PKR 7,500/month.']);

      // A non-matching message takes the IF node's false branch.
      await inbound(ws, waId, 'hello');
      await vi.waitFor(() => expect(receiver.at('/n8n/cloudvision')).toHaveLength(2), WAIT);
      expect(await n8nExecution(receiver.at('/n8n/cloudvision')[1]!, hook.body.secret, key)).toBeNull();

      // Revoked key.
      await http().post(`/api-keys/${keyId}/revoke`).set('Cookie', ws.cookie);
      await inbound(ws, waId, 'price');
      await vi.waitFor(() => expect(receiver.at('/n8n/cloudvision')).toHaveLength(3), WAIT);
      expect((await n8nExecution(receiver.at('/n8n/cloudvision')[2]!, hook.body.secret, key))!.status).toBe(401);

      // Plan without API access (webhooks still included).
      const fresh = await createKey(ws, ['messages:send']);
      await grantPlan(prisma(), ws, { apiAccessEnabled: false });
      await inbound(ws, waId, 'price');
      await vi.waitFor(() => expect(receiver.at('/n8n/cloudvision')).toHaveLength(4), WAIT);
      const noApi = await n8nExecution(receiver.at('/n8n/cloudvision')[3]!, hook.body.secret, fresh.key);
      expect(noApi!.status).toBe(403);
      expect(noApi!.body.error.code).toBe('api_access_not_in_plan');
      expect(textSends).toHaveBeenCalledTimes(1);
    });
  });

  // --- the SaaS onboarding path, with no database edits -----------------------------------------

  describe('new customer: signup -> plan -> approval -> self-service webhook and API key', () => {
    beforeAll(() => {
      execSync('npm run seed:plans --workspace @cloudvision/database', { cwd: path.resolve(__dirname, '../../..'), stdio: 'pipe' });
    });

    async function signUpAndChoose(planCode: string) {
      const payload = validSignupPayload();
      const signup = await http().post('/auth/signup').send(payload);
      expect(signup.status).toBe(200);
      const cookie = (signup.headers['set-cookie'] as unknown as string[])[0]!.split(';')[0]!;
      expect((await http().post('/plans/select').set('Cookie', cookie).send({ planCode })).status).toBe(200);
      const company = await prisma().company.findFirstOrThrow({ where: { createdById: signup.body.userId } });
      return { cookie, company };
    }

    async function approve(companyId: string) {
      const admin = await seedSuperAdminUser(prisma());
      const adminCookie = await loginAndGetCookie(app, admin.email);
      expect((await http().post(`/admin/workspaces/${companyId}/approve`).set('Cookie', adminCookie)).status).toBe(200);
    }

    it('an approved customer on an eligible plan creates their own webhook and API key, scoped automatically', async () => {
      const { cookie, company } = await signUpAndChoose('professional');

      // Before approval nothing integration-related is reachable.
      expect((await http().post('/api-keys').set('Cookie', cookie).send({ name: 'n8n', scopes: ['contacts:read'] })).status).toBe(403);

      await approve(company.id);

      const usage = await http().get('/api-keys/usage').set('Cookie', cookie);
      expect(usage.body).toMatchObject({ plan: { code: 'professional' }, subscriptionStatus: 'ACTIVE', api: { enabled: true }, webhooks: { enabled: true } });

      const hook = await http().post('/outbound-webhooks').set('Cookie', cookie).send({ url: 'http://127.0.0.1:9/n8n', events: ['message.received'] });
      expect(hook.status).toBe(201);
      const created = await http().post('/api-keys').set('Cookie', cookie).send({ name: 'n8n', scopes: ['contacts:read'] });
      expect(created.status).toBe(201);

      const [keyRow, hookRow] = await Promise.all([
        prisma().apiKey.findUniqueOrThrow({ where: { id: created.body.apiKey.id } }),
        prisma().outboundWebhookSubscription.findUniqueOrThrow({ where: { id: hook.body.webhook.id } }),
      ]);
      for (const row of [keyRow, hookRow]) {
        expect(row).toMatchObject({ organizationId: company.organizationId, companyId: company.id });
      }
      expect((await getV1(created.body.key, 'contacts')).status).toBe(200);
    });

    it('a customer on a plan without integrations is refused both, server-side', async () => {
      const { cookie, company } = await signUpAndChoose('starter');
      await approve(company.id);
      const hook = await http().post('/outbound-webhooks').set('Cookie', cookie).send({ url: 'http://127.0.0.1:9/n8n', events: ['message.received'] });
      const key = await http().post('/api-keys').set('Cookie', cookie).send({ name: 'n8n', scopes: ['contacts:read'] });
      expect([hook.status, hook.body.code]).toEqual([403, 'webhooks_not_in_plan']);
      expect([key.status, key.body.code]).toEqual([403, 'api_access_not_in_plan']);
    });
  });
});
