import { createHmac, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import type { INestApplication } from '@nestjs/common';
import { Prisma } from '@cloudvision/database';
import { verifyOutboundWebhookSignature, type OutboundWebhookEnvelope } from '@cloudvision/shared';
import {
  OUTBOUND_WEBHOOK_MAX_ATTEMPTS,
  OUTBOUND_WEBHOOK_RETRY_DELAYS_MS,
  OutboundWebhookDeliveryService,
} from '../src/outbound-webhooks/outbound-webhook-delivery.service';
import { OutboundWebhookEventsService } from '../src/outbound-webhooks/outbound-webhook-events.service';
import {
  buildOutboundWebhookJobId,
  OUTBOUND_WEBHOOK_JOB,
} from '../src/outbound-webhooks/outbound-webhook-queue.service';
import { OutboundWebhookSecretCipher } from '../src/outbound-webhooks/outbound-webhook-secret-cipher';
import type { ResolvedAddress } from '../src/outbound-webhooks/webhook-destination';
import { createTestApp, getPrisma, grantPlan, loginAndGetCookie, seedOrgWithUser, selectWorkspace } from './helpers';
import { FakeMetaGraphClient } from './fake-meta-graph-client';
import {
  closeWebhookQueue,
  deliverQueuedJobForBody,
  startWebhookWorker,
  webhookQueue,
  type RunningWebhookWorker,
} from './webhook-queue-harness';
import {
  closeOutboundWebhookQueue,
  outboundWebhookQueue,
  startOutboundWebhookWorker,
  WebhookReceiver,
  type ReceivedWebhook,
  type RunningOutboundWorker,
} from './outbound-webhook-harness';

const META_APP_SECRET = 'test-meta-app-secret';
const ACCESS_TOKEN = `EAAG${'x'.repeat(40)}`;
const WAIT = { timeout: 15_000, interval: 50 };

type MembershipRole = Parameters<typeof seedOrgWithUser>[1];

interface Workspace {
  userId: string;
  email: string;
  organizationId: string;
  companyId: string;
  cookie: string;
  phoneNumberId?: string;
}

function signMeta(body: string): string {
  return `sha256=${createHmac('sha256', META_APP_SECRET).update(body).digest('hex')}`;
}

function newWaId(): string {
  return `1555${randomUUID().replace(/\D/g, '').padEnd(9, '7').slice(0, 9)}`;
}

function inboundBody(phoneNumberId: string, text: string, options: { waId?: string; messageId?: string; extra?: string } = {}) {
  const waId = options.waId ?? newWaId();
  const messageId = options.messageId ?? `wamid.${randomUUID()}`;
  const body = JSON.stringify({
    object: 'whatsapp_business_account',
    entry: [
      {
        id: options.extra ?? 'waba-1',
        changes: [
          {
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              metadata: { display_phone_number: '15550000000', phone_number_id: phoneNumberId },
              contacts: [{ profile: { name: 'Webhook Tester' }, wa_id: waId }],
              messages: [
                { from: waId, id: messageId, timestamp: `${Math.floor(Date.now() / 1000)}`, type: 'text', text: { body: text } },
              ],
            },
          },
        ],
      },
    ],
  });
  return { body, waId, messageId };
}

function statusBody(phoneNumberId: string, wamid: string, status: string, recipientId: string) {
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
              statuses: [
                {
                  id: wamid,
                  status,
                  timestamp: `${Math.floor(Date.now() / 1000)}`,
                  recipient_id: recipientId,
                  ...(status === 'failed' ? { errors: [{ code: 131026, title: 'Message undeliverable' }] } : {}),
                },
              ],
            },
          },
        ],
      },
    ],
  });
}

function envelopeOf(received: ReceivedWebhook): OutboundWebhookEnvelope<Record<string, any>> {
  return JSON.parse(received.rawBody) as OutboundWebhookEnvelope<Record<string, any>>;
}

function verifies(received: ReceivedWebhook, secret: string): boolean {
  return verifyOutboundWebhookSignature({
    secret,
    rawBody: received.rawBody,
    timestampHeader: received.headers['x-cloudvision-timestamp'] as string | undefined,
    signatureHeader: received.headers['x-cloudvision-signature'] as string | undefined,
  });
}

describe('Outbound tenant webhooks (Step 5)', () => {
  let app: INestApplication;
  let fakeMeta: FakeMetaGraphClient;
  let receiver: WebhookReceiver;
  let deliveryService: OutboundWebhookDeliveryService;
  const outboundWorkers: RunningOutboundWorker[] = [];
  const metaWorkers: RunningWebhookWorker[] = [];

  beforeAll(async () => {
    fakeMeta = new FakeMetaGraphClient();
    app = await createTestApp({ metaClient: fakeMeta });
    deliveryService = app.get(OutboundWebhookDeliveryService);
    receiver = new WebhookReceiver();
    await receiver.start();
    await outboundWebhookQueue().obliterate({ force: true });
    await webhookQueue().obliterate({ force: true });
  });

  beforeEach(async () => {
    await outboundWebhookQueue().obliterate({ force: true });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    deliveryService.requestTimeoutMs = 10_000;
    while (outboundWorkers.length > 0) await outboundWorkers.pop()!.close();
    while (metaWorkers.length > 0) await metaWorkers.pop()!.close();
  });

  afterAll(async () => {
    await outboundWebhookQueue().obliterate({ force: true });
    await webhookQueue().obliterate({ force: true });
    await closeOutboundWebhookQueue();
    await closeWebhookQueue();
    await receiver.stop();
    await app.close();
  });

  // --- helpers --------------------------------------------------------------

  const prisma = () => getPrisma(app);
  const http = (target: INestApplication = app) => request(target.getHttpServer());

  async function workspace(role: MembershipRole = 'COMPANY_ADMIN', target: INestApplication = app): Promise<Workspace> {
    const member = await seedOrgWithUser(getPrisma(target), role);
    // Webhooks are a plan entitlement (Step 6): every workspace here is on a
    // plan that includes them, unless a test changes it.
    await grantPlan(getPrisma(target), member);
    const cookie = await loginAndGetCookie(target, member.email);
    await selectWorkspace(target, cookie, member.organizationId, member.companyId);
    return { ...member, cookie };
  }

  async function connectedWorkspace(): Promise<Workspace & { phoneNumberId: string }> {
    const ws = await workspace();
    const phoneNumberId = randomUUID().replace(/\D/g, '').padEnd(15, '8').slice(0, 15);
    const wabaId = `waba${phoneNumberId}`.slice(0, 15);
    fakeMeta.registerWaba(wabaId, [phoneNumberId]);
    const res = await http()
      .post('/whatsapp/connection/manual')
      .set('Cookie', ws.cookie)
      .send({ phoneNumberId, wabaId, accessToken: ACCESS_TOKEN, webhookVerifyToken: 'a-verify-token-value' });
    if (res.status !== 200) throw new Error(`connect failed: ${res.status} ${JSON.stringify(res.body)}`);
    return { ...ws, phoneNumberId };
  }

  async function createWebhook(
    ws: Workspace,
    url: string,
    events: string[] = ['message.received'],
    target: INestApplication = app,
  ): Promise<{ id: string; secret: string }> {
    const res = await http(target).post('/outbound-webhooks').set('Cookie', ws.cookie).send({ url, events });
    if (res.status !== 201) throw new Error(`create webhook failed: ${res.status} ${JSON.stringify(res.body)}`);
    return { id: res.body.webhook.id, secret: res.body.secret };
  }

  function postMeta(body: string, target: INestApplication = app) {
    return http(target)
      .post('/webhooks/meta/whatsapp')
      .set('content-type', 'application/json')
      .set('x-hub-signature-256', signMeta(body))
      .send(body);
  }

  /** Stores a Meta webhook and runs its processing job synchronously. */
  async function processMeta(body: string): Promise<void> {
    expect((await postMeta(body)).status).toBe(200);
    await deliverQueuedJobForBody(app, body);
  }

  /** Stages one message.received-shaped event for a company directly, as emission does. */
  async function stageEvent(ws: Workspace, type = 'message.received', target: INestApplication = app) {
    const events = target.get(OutboundWebhookEventsService);
    const staged = await getPrisma(target).$transaction((tx) =>
      events.stage(tx, {
        organizationId: ws.organizationId,
        companyId: ws.companyId,
        type,
        idempotencyKey: `test:${randomUUID()}`,
        data: async () => ({ organizationId: ws.organizationId, companyId: ws.companyId, probe: randomUUID() }),
      }),
    );
    // Not dispatched: these tests drive attempts themselves.
    return staged;
  }

  function delivery(id: string) {
    return prisma().outboundWebhookDelivery.findUniqueOrThrow({ where: { id } });
  }

  async function outboundWorker(options: { concurrency?: number } = {}) {
    const running = await startOutboundWebhookWorker(app, options);
    outboundWorkers.push(running);
    return running;
  }

  // --- subscriptions, secrets, permissions ------------------------------------

  describe('subscription management', () => {
    it('creates a subscription, returns the secret once, and never exposes it again', async () => {
      const ws = await workspace();
      const res = await http()
        .post('/outbound-webhooks')
        .set('Cookie', ws.cookie)
        .send({ url: receiver.url('/mgmt/create'), description: 'n8n', events: ['message.received', 'message.read'] });

      expect(res.status).toBe(201);
      expect(res.body.secret).toMatch(/^whsec_[A-Za-z0-9_-]{43}$/);
      expect(res.body.webhook).toMatchObject({
        url: receiver.url('/mgmt/create'),
        description: 'n8n',
        events: ['message.received', 'message.read'],
        isActive: true,
      });
      expect(Object.keys(res.body.webhook)).not.toContain('secret');
      const secret: string = res.body.secret;
      const id: string = res.body.webhook.id;

      const list = await http().get('/outbound-webhooks').set('Cookie', ws.cookie);
      const detail = await http().get(`/outbound-webhooks/${id}`).set('Cookie', ws.cookie);
      const patched = await http().patch(`/outbound-webhooks/${id}`).set('Cookie', ws.cookie).send({ description: 'renamed' });
      expect([list.status, detail.status, patched.status]).toEqual([200, 200, 200]);
      expect(list.body.webhooks.map((w: { id: string }) => w.id)).toEqual([id]);
      for (const body of [list.body, detail.body, patched.body]) {
        const text = JSON.stringify(body);
        expect(text).not.toContain(secret);
        expect(text).not.toMatch(/secretEncrypted|secret_encrypted|secretEncryptionMetadata/);
      }
    });

    it('stores the secret only as AES-256-GCM ciphertext bound to the subscription and company', async () => {
      const ws = await workspace();
      const { id, secret } = await createWebhook(ws, receiver.url('/mgmt/encrypted'));
      const row = await prisma().outboundWebhookSubscription.findUniqueOrThrow({ where: { id } });

      expect(row.secretEncrypted).not.toContain(secret);
      expect(row.secretEncrypted).not.toContain(secret.slice(6));
      expect(JSON.stringify(row.secretEncryptionMetadata)).not.toContain(secret);
      expect(row.secretEncryptionMetadata).toMatchObject({ algorithm: 'aes-256-gcm' });

      const cipher = app.get(OutboundWebhookSecretCipher);
      await expect(cipher.decrypt(row, ws.companyId, id)).resolves.toBe(secret);
      // Associated-data binding: the same ciphertext is useless on another row or tenant.
      await expect(cipher.decrypt(row, ws.companyId, randomUUID())).rejects.toThrow();
      await expect(cipher.decrypt(row, randomUUID(), id)).rejects.toThrow();
    });

    it('rotating returns a new secret once; future deliveries are signed with it, not the old one', async () => {
      const ws = await workspace();
      const { id, secret: oldSecret } = await createWebhook(ws, receiver.url('/mgmt/rotate'));
      const staged = await stageEvent(ws);

      const rotated = await http().post(`/outbound-webhooks/${id}/rotate-secret`).set('Cookie', ws.cookie);
      expect(rotated.status).toBe(200);
      const newSecret: string = rotated.body.secret;
      expect(newSecret).toMatch(/^whsec_/);
      expect(newSecret).not.toBe(oldSecret);
      expect(rotated.body.webhook.secretRotatedAt).toBeTruthy();

      // A delivery staged before rotation but attempted after it uses the new secret.
      expect(await deliveryService.attempt(staged.deliveryIds[0]!)).toBe('delivered');
      const [received] = receiver.at('/mgmt/rotate');
      expect(verifies(received!, newSecret)).toBe(true);
      expect(verifies(received!, oldSecret)).toBe(false);
    });

    it('validates input and requires webhooks:manage (COMPANY_ADMIN and above)', async () => {
      const admin = await workspace();
      const invalid = [
        { url: receiver.url('/x'), events: [] },
        { url: receiver.url('/x'), events: ['message.unknown'] },
        { url: receiver.url('/x'), events: ['webhook.test'] },
        { url: 'not a url', events: ['message.received'] },
        { events: ['message.received'] },
      ];
      for (const body of invalid) {
        const res = await http().post('/outbound-webhooks').set('Cookie', admin.cookie).send(body);
        expect(res.status, JSON.stringify(body)).toBe(400);
      }

      for (const role of ['AGENT', 'VIEWER', 'MANAGER'] as const) {
        const member = await workspace(role);
        const create = await http()
          .post('/outbound-webhooks')
          .set('Cookie', member.cookie)
          .send({ url: receiver.url('/x'), events: ['message.received'] });
        const list = await http().get('/outbound-webhooks').set('Cookie', member.cookie);
        const deliveries = await http().get('/outbound-webhook-deliveries').set('Cookie', member.cookie);
        expect([create.status, list.status, deliveries.status], role).toEqual([403, 403, 403]);
      }
      expect((await http().get('/outbound-webhooks')).status).toBe(401);
    });

    it('deleting hides the subscription, cancels its pending deliveries and keeps history', async () => {
      const ws = await workspace();
      const { id } = await createWebhook(ws, receiver.url('/mgmt/delete'));
      const staged = await stageEvent(ws);

      const res = await http().delete(`/outbound-webhooks/${id}`).set('Cookie', ws.cookie);
      expect(res.status).toBe(200);
      expect((await http().get(`/outbound-webhooks/${id}`).set('Cookie', ws.cookie)).status).toBe(404);
      expect((await http().get('/outbound-webhooks').set('Cookie', ws.cookie)).body.webhooks).toEqual([]);

      const cancelled = await delivery(staged.deliveryIds[0]!);
      expect(cancelled.status).toBe('CANCELLED');
      expect(await deliveryService.attempt(cancelled.id)).toBe('skipped');
      expect(receiver.at('/mgmt/delete')).toHaveLength(0);
      expect((await http().get(`/outbound-webhook-deliveries/${cancelled.id}`).set('Cookie', ws.cookie)).status).toBe(200);
    });
  });

  // --- tenant isolation --------------------------------------------------------

  describe('tenant isolation', () => {
    it("tenant B can neither read, change, test, rotate nor delete tenant A's webhook or deliveries", async () => {
      const a = await workspace();
      const b = await workspace();
      const { id } = await createWebhook(a, receiver.url('/iso/a'));
      const staged = await stageEvent(a);
      const deliveryId = staged.deliveryIds[0]!;

      const attempts = [
        http().get(`/outbound-webhooks/${id}`).set('Cookie', b.cookie),
        http().patch(`/outbound-webhooks/${id}`).set('Cookie', b.cookie).send({ isActive: false }),
        http().delete(`/outbound-webhooks/${id}`).set('Cookie', b.cookie),
        http().post(`/outbound-webhooks/${id}/rotate-secret`).set('Cookie', b.cookie),
        http().post(`/outbound-webhooks/${id}/test`).set('Cookie', b.cookie),
        http().get(`/outbound-webhook-deliveries/${deliveryId}`).set('Cookie', b.cookie),
        http().post(`/outbound-webhook-deliveries/${deliveryId}/retry`).set('Cookie', b.cookie),
      ];
      for (const res of await Promise.all(attempts)) expect(res.status).toBe(404);

      expect((await http().get('/outbound-webhooks').set('Cookie', b.cookie)).body.webhooks).toEqual([]);
      const bDeliveries = await http().get(`/outbound-webhook-deliveries?subscriptionId=${id}`).set('Cookie', b.cookie);
      expect(bDeliveries.body.deliveries).toEqual([]);

      // Nothing changed for A.
      const row = await prisma().outboundWebhookSubscription.findUniqueOrThrow({ where: { id } });
      expect(row).toMatchObject({ isActive: true, deletedAt: null, secretRotatedAt: null });
      expect((await delivery(deliveryId)).status).toBe('PENDING');
    });

    it("a tenant's subscription never receives another tenant's message events", async () => {
      const a = await connectedWorkspace();
      const b = await connectedWorkspace();
      await createWebhook(a, receiver.url('/iso/events-a'));
      const bHook = await createWebhook(b, receiver.url('/iso/events-b'));

      await processMeta(inboundBody(a.phoneNumberId, 'for A only').body);

      const aEvents = await prisma().outboundWebhookEvent.findMany({ where: { companyId: a.companyId } });
      expect(aEvents.map((event) => event.eventType)).toEqual(['message.received']);
      expect(await prisma().outboundWebhookEvent.count({ where: { companyId: b.companyId } })).toBe(0);
      expect(await prisma().outboundWebhookDelivery.count({ where: { subscriptionId: bHook.id } })).toBe(0);
    });
  });

  // --- the full pipeline -----------------------------------------------------

  describe('message.received end to end: Meta -> CloudVision -> queue -> worker -> receiver', () => {
    it('delivers one signed event per matching active subscription through the real workers', async () => {
      const ws = await connectedWorkspace();
      const hookA = await createWebhook(ws, receiver.url('/e2e/a'), ['message.received']);
      const hookB = await createWebhook(ws, receiver.url('/e2e/b'), ['message.received', 'message.read']);
      const notSubscribed = await createWebhook(ws, receiver.url('/e2e/c'), ['message.read']);
      const disabled = await createWebhook(ws, receiver.url('/e2e/d'), ['message.received']);
      expect(
        (await http().patch(`/outbound-webhooks/${disabled.id}`).set('Cookie', ws.cookie).send({ isActive: false })).status,
      ).toBe(200);

      metaWorkers.push(await startWebhookWorker(app));
      const worker = await outboundWorker();

      const inbound = inboundBody(ws.phoneNumberId, 'Hello n8n');
      expect((await postMeta(inbound.body)).status).toBe(200);

      await vi.waitFor(() => {
        expect(receiver.at('/e2e/a')).toHaveLength(1);
        expect(receiver.at('/e2e/b')).toHaveLength(1);
      }, WAIT);

      // Exactly one event and one delivery per matching active subscription.
      const events = await prisma().outboundWebhookEvent.findMany({ where: { companyId: ws.companyId } });
      expect(events).toHaveLength(1);
      const deliveries = await prisma().outboundWebhookDelivery.findMany({ where: { eventId: events[0]!.id } });
      expect(deliveries.map((d) => d.subscriptionId).sort()).toEqual([hookA.id, hookB.id].sort());
      await vi.waitFor(async () => {
        const rows = await prisma().outboundWebhookDelivery.findMany({ where: { eventId: events[0]!.id } });
        expect(rows.every((row) => row.status === 'DELIVERED')).toBe(true);
      }, WAIT);
      for (const row of await prisma().outboundWebhookDelivery.findMany({ where: { eventId: events[0]!.id } })) {
        expect(row).toMatchObject({ attemptCount: 1, responseStatus: 200, lastError: null, claimToken: null });
        expect(row.deliveredAt).toBeTruthy();
      }
      expect(worker.failed).toEqual([]);

      const message = await prisma().message.findFirstOrThrow({
        where: { companyId: ws.companyId, metaMessageId: inbound.messageId },
      });
      for (const [path, hook] of [
        ['/e2e/a', hookA],
        ['/e2e/b', hookB],
      ] as const) {
        const received = receiver.at(path)[0]!;
        const envelope = envelopeOf(received);
        expect(received.headers['content-type']).toBe('application/json');
        expect(received.headers['x-cloudvision-event-id']).toBe(events[0]!.id);
        expect(received.headers['x-cloudvision-event-type']).toBe('message.received');
        expect(received.headers['x-cloudvision-delivery-id']).toBe(deliveries.find((d) => d.subscriptionId === hook.id)!.id);
        expect(received.rawBody).toBe(events[0]!.body);

        // HMAC verifies with this subscription's secret, and fails with any other.
        expect(verifies(received, hook.secret)).toBe(true);
        expect(verifies(received, hook === hookA ? hookB.secret : hookA.secret)).toBe(false);
        expect(verifies(received, 'whsec_wrong')).toBe(false);

        expect(envelope).toMatchObject({
          version: '1',
          id: events[0]!.id,
          type: 'message.received',
          data: {
            organizationId: ws.organizationId,
            companyId: ws.companyId,
            message: {
              id: message.id,
              providerMessageId: inbound.messageId,
              conversationId: message.conversationId,
              direction: 'INBOUND',
              type: 'TEXT',
              status: 'RECEIVED',
              text: 'Hello n8n',
              media: null,
              errorMessage: null,
              contact: { id: message.contactId, waId: inbound.waId, phone: `+${inbound.waId}`, displayName: 'Webhook Tester' },
            },
          },
        });
        expect(new Date(envelope.createdAt).toISOString()).toBe(envelope.createdAt);
        // Nothing sensitive leaks into the payload.
        for (const forbidden of [ACCESS_TOKEN, hookA.secret, hookB.secret, process.env.INTERNAL_WORKER_SECRET!, 'claimToken', 'createdByUserId']) {
          expect(received.rawBody).not.toContain(forbidden);
        }
      }

      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(receiver.at('/e2e/c')).toHaveLength(0);
      expect(await prisma().outboundWebhookDelivery.count({ where: { subscriptionId: notSubscribed.id } })).toBe(0);
      expect(receiver.at('/e2e/d')).toHaveLength(0);
      expect(await prisma().outboundWebhookDelivery.count({ where: { subscriptionId: disabled.id } })).toBe(0);
    });

    it('a Meta retry of the same message never creates a second event', async () => {
      const ws = await connectedWorkspace();
      await createWebhook(ws, receiver.url('/e2e/dedupe'));
      const first = inboundBody(ws.phoneNumberId, 'once');
      await processMeta(first.body);
      // Same wamid in a byte-different payload: a new MetaWebhookEvent row,
      // whose processing hits the message's unique constraint.
      const retry = inboundBody(ws.phoneNumberId, 'once', { waId: first.waId, messageId: first.messageId, extra: 'waba-retry' });
      await processMeta(retry.body);
      // And the identical payload again (digest dedupe).
      expect((await postMeta(first.body)).status).toBe(200);

      expect(await prisma().outboundWebhookEvent.count({ where: { companyId: ws.companyId } })).toBe(1);
      expect(await prisma().message.count({ where: { companyId: ws.companyId } })).toBe(1);
    });

    it('a company with no matching subscription stores no events at all', async () => {
      const ws = await connectedWorkspace();
      await createWebhook(ws, receiver.url('/e2e/read-only'), ['message.read']);
      await processMeta(inboundBody(ws.phoneNumberId, 'nobody listens').body);
      expect(await prisma().message.count({ where: { companyId: ws.companyId } })).toBe(1);
      expect(await prisma().outboundWebhookEvent.count({ where: { companyId: ws.companyId } })).toBe(0);
      expect(await prisma().outboundWebhookDelivery.count({ where: { companyId: ws.companyId } })).toBe(0);
    });
  });

  describe('message status events', () => {
    it('emits sent, delivered, read and failed once per transition, with the right tenant and status', async () => {
      const ws = await connectedWorkspace();
      await createWebhook(ws, receiver.url('/status/all'), ['message.sent', 'message.delivered', 'message.read', 'message.failed']);

      // An inbound message opens the 24h window and the conversation.
      const inbound = inboundBody(ws.phoneNumberId, 'hi');
      await processMeta(inbound.body);
      const conversation = await prisma().conversation.findFirstOrThrow({ where: { companyId: ws.companyId } });

      const wamid = `wamid.out-${randomUUID()}`;
      vi.spyOn(fakeMeta, 'sendTextMessage').mockResolvedValueOnce({ metaMessageId: wamid });
      const reply = await http()
        .post(`/inbox/conversations/${conversation.id}/reply`)
        .set('Cookie', ws.cookie)
        .send({ body: 'Thanks!' });
      expect(reply.status).toBe(200);
      const outbound = await prisma().message.findFirstOrThrow({ where: { companyId: ws.companyId, metaMessageId: wamid } });

      await processMeta(statusBody(ws.phoneNumberId, wamid, 'sent', inbound.waId)); // same status as the API already set
      await processMeta(statusBody(ws.phoneNumberId, wamid, 'delivered', inbound.waId));
      await processMeta(statusBody(ws.phoneNumberId, wamid, 'delivered', inbound.waId)); // duplicate
      await processMeta(statusBody(ws.phoneNumberId, wamid, 'read', inbound.waId));
      await processMeta(statusBody(ws.phoneNumberId, wamid, 'delivered', inbound.waId)); // out of order: no regression

      vi.spyOn(fakeMeta, 'sendTextMessage').mockRejectedValueOnce(new Error('boom'));
      const failedReply = await http()
        .post(`/inbox/conversations/${conversation.id}/reply`)
        .set('Cookie', ws.cookie)
        .send({ body: 'This one fails' });
      expect(failedReply.status).toBe(409);
      const failedMessage = await prisma().message.findFirstOrThrow({
        where: { companyId: ws.companyId, status: 'FAILED' },
      });

      const events = await prisma().outboundWebhookEvent.findMany({
        where: { companyId: ws.companyId },
        orderBy: { createdAt: 'asc' },
      });
      expect(events.map((event) => event.eventType)).toEqual([
        'message.sent',
        'message.delivered',
        'message.read',
        'message.failed',
      ]);
      const [sent, delivered, read, failed] = events.map((event) => JSON.parse(event.body) as OutboundWebhookEnvelope<Record<string, any>>);
      expect(sent!.data.message).toMatchObject({ id: outbound.id, direction: 'OUTBOUND', status: 'SENT', providerMessageId: wamid, text: 'Thanks!' });
      expect(delivered!.data.message).toMatchObject({ id: outbound.id, status: 'DELIVERED' });
      expect(delivered!.data.message.deliveredAt).toBeTruthy();
      expect(read!.data.message).toMatchObject({ id: outbound.id, status: 'READ' });
      expect(failed!.data.message).toMatchObject({ id: failedMessage.id, status: 'FAILED', errorMessage: 'Meta rejected this message.' });
      for (const envelope of [sent, delivered, read, failed]) {
        expect(envelope!.data).toMatchObject({ organizationId: ws.organizationId, companyId: ws.companyId });
      }
      expect(await prisma().outboundWebhookDelivery.count({ where: { companyId: ws.companyId } })).toBe(4);

      // Meta reporting the failure afterwards does not emit a second message.failed.
      await processMeta(statusBody(ws.phoneNumberId, wamid, 'failed', inbound.waId));
      expect(await prisma().outboundWebhookEvent.count({ where: { companyId: ws.companyId, eventType: 'message.failed' } })).toBe(2);
    });
  });

  // --- delivery semantics ------------------------------------------------------

  describe('delivery outcomes and retries', () => {
    async function setup(path: string) {
      const ws = await workspace();
      const hook = await createWebhook(ws, receiver.url(path));
      const staged = await stageEvent(ws);
      return { ws, hook, deliveryId: staged.deliveryIds[0]!, eventId: staged.eventId! };
    }

    it('2xx marks the delivery DELIVERED', async () => {
      const { deliveryId } = await setup('/retry/ok');
      receiver.script('/retry/ok', { status: 204, body: '' });
      expect(await deliveryService.attempt(deliveryId)).toBe('delivered');
      expect(await delivery(deliveryId)).toMatchObject({ status: 'DELIVERED', responseStatus: 204, attemptCount: 1, nextAttemptAt: null });
    });

    it('500 schedules a retry; the retry resends the identical body under the same event id', async () => {
      const { deliveryId, eventId } = await setup('/retry/500');
      receiver.script('/retry/500', { status: 500, body: 'n8n is down' }, { status: 200 });

      const before = Date.now();
      expect(await deliveryService.attempt(deliveryId)).toBe('retrying');
      const retrying = await delivery(deliveryId);
      expect(retrying).toMatchObject({ status: 'RETRYING', attemptCount: 1, responseStatus: 500, responseBodyPreview: 'n8n is down' });
      expect(retrying.lastError).toMatch(/HTTP 500/);
      const delay = retrying.nextAttemptAt!.getTime() - before;
      expect(delay).toBeGreaterThanOrEqual(OUTBOUND_WEBHOOK_RETRY_DELAYS_MS[0] - 1_000);
      expect(delay).toBeLessThanOrEqual(OUTBOUND_WEBHOOK_RETRY_DELAYS_MS[0] + 5_000);

      // Not due yet: nothing happens.
      expect(await deliveryService.attempt(deliveryId)).toBe('skipped');
      expect(receiver.at('/retry/500')).toHaveLength(1);

      // Once due, it is delivered.
      expect(await deliveryService.attempt(deliveryId, new Date(Date.now() + OUTBOUND_WEBHOOK_RETRY_DELAYS_MS[0] + 1_000))).toBe('delivered');
      const [first, second] = receiver.at('/retry/500');
      expect(first!.headers['x-cloudvision-event-id']).toBe(eventId);
      expect(second!.headers['x-cloudvision-event-id']).toBe(eventId);
      expect(second!.rawBody).toBe(first!.rawBody);
      expect(await delivery(deliveryId)).toMatchObject({ status: 'DELIVERED', attemptCount: 2 });
    });

    it('408, 429 and every 5xx are retried', async () => {
      for (const status of [408, 429, 502, 503, 504]) {
        const path = `/retry/status-${status}`;
        const { deliveryId } = await setup(path);
        receiver.script(path, { status });
        expect(await deliveryService.attempt(deliveryId), String(status)).toBe('retrying');
        expect(await delivery(deliveryId)).toMatchObject({ status: 'RETRYING', responseStatus: status });
      }
    });

    it('permanent 4xx responses fail without retrying', async () => {
      for (const status of [400, 401, 403, 404, 410, 422]) {
        const path = `/retry/permanent-${status}`;
        const { deliveryId } = await setup(path);
        receiver.script(path, { status });
        expect(await deliveryService.attempt(deliveryId), String(status)).toBe('failed');
        expect(await delivery(deliveryId)).toMatchObject({ status: 'FAILED', responseStatus: status, attemptCount: 1, nextAttemptAt: null });
        expect(await deliveryService.attempt(deliveryId, new Date(Date.now() + 24 * 3_600_000))).toBe('skipped');
        expect(receiver.at(path)).toHaveLength(1);
      }
    });

    it('a network failure and a timeout are both retried', async () => {
      const ws = await workspace();
      const refused = await createWebhook(ws, 'http://127.0.0.1:1/unreachable');
      const refusedEvent = await stageEvent(ws);
      const refusedDelivery = refusedEvent.deliveryIds[0]!;
      expect(await deliveryService.attempt(refusedDelivery)).toBe('retrying');
      expect((await delivery(refusedDelivery)).lastError).toMatch(/could not be completed/);
      expect((await delivery(refusedDelivery)).subscriptionId).toBe(refused.id);

      const { deliveryId } = await setup('/retry/slow');
      receiver.script('/retry/slow', { status: 200, delayMs: 2_000 });
      deliveryService.requestTimeoutMs = 300;
      expect(await deliveryService.attempt(deliveryId)).toBe('retrying');
      expect(await delivery(deliveryId)).toMatchObject({ status: 'RETRYING', responseStatus: null });
      expect((await delivery(deliveryId)).lastError).toMatch(/timed out/);
    });

    it(`gives up after ${OUTBOUND_WEBHOOK_MAX_ATTEMPTS} attempts`, async () => {
      const { deliveryId } = await setup('/retry/exhaust');
      receiver.script('/retry/exhaust', { status: 500 });
      await prisma().outboundWebhookDelivery.update({
        where: { id: deliveryId },
        data: { attemptCount: OUTBOUND_WEBHOOK_MAX_ATTEMPTS - 1 },
      });
      expect(await deliveryService.attempt(deliveryId)).toBe('failed');
      const row = await delivery(deliveryId);
      expect(row).toMatchObject({ status: 'FAILED', attemptCount: OUTBOUND_WEBHOOK_MAX_ATTEMPTS, nextAttemptAt: null });
      expect(row.lastError).toMatch(/Gave up after 5 attempts/);
    });

    it('does not follow redirects: a 3xx fails permanently and the redirect target is never requested', async () => {
      const { deliveryId } = await setup('/retry/redirect');
      receiver.script('/retry/redirect', { status: 302, headers: { location: receiver.url('/retry/redirect-target') } });
      expect(await deliveryService.attempt(deliveryId)).toBe('failed');
      expect((await delivery(deliveryId)).lastError).toMatch(/redirects are not followed/);
      expect(receiver.at('/retry/redirect-target')).toHaveLength(0);
    });

    it('recovers a delivery whose previous attempt crashed (expired lease)', async () => {
      const { deliveryId } = await setup('/retry/lease');
      await prisma().outboundWebhookDelivery.update({
        where: { id: deliveryId },
        data: { status: 'PROCESSING', attemptCount: 1, claimToken: randomUUID(), claimedAt: new Date(Date.now() - 3 * 60_000) },
      });
      expect(await deliveryService.attempt(deliveryId)).toBe('delivered');
      expect(await delivery(deliveryId)).toMatchObject({ status: 'DELIVERED', attemptCount: 2 });
    });

    it('a disabled subscription cancels its pending deliveries and receives nothing new', async () => {
      const ws = await connectedWorkspace();
      const hook = await createWebhook(ws, receiver.url('/retry/disabled'));
      const staged = await stageEvent(ws);
      await http().patch(`/outbound-webhooks/${hook.id}`).set('Cookie', ws.cookie).send({ isActive: false });

      expect(await deliveryService.attempt(staged.deliveryIds[0]!)).toBe('cancelled');
      expect((await delivery(staged.deliveryIds[0]!)).status).toBe('CANCELLED');

      await processMeta(inboundBody(ws.phoneNumberId, 'after disable').body);
      expect(await prisma().outboundWebhookDelivery.count({ where: { subscriptionId: hook.id } })).toBe(1);
      expect(receiver.at('/retry/disabled')).toHaveLength(0);
    });
  });

  describe('idempotency and concurrency', () => {
    it('concurrent attempts and duplicate jobs for one delivery send exactly one request', async () => {
      const ws = await workspace();
      await createWebhook(ws, receiver.url('/concurrency/direct'));
      receiver.script('/concurrency/direct', { status: 200, delayMs: 400 });
      const direct = (await stageEvent(ws)).deliveryIds[0]!;
      const outcomes = await Promise.all([
        deliveryService.attempt(direct),
        deliveryService.attempt(direct),
        deliveryService.attempt(direct),
      ]);
      expect(outcomes.sort()).toEqual(['delivered', 'skipped', 'skipped']);
      expect(receiver.at('/concurrency/direct')).toHaveLength(1);

      const ws2 = await workspace();
      await createWebhook(ws2, receiver.url('/concurrency/jobs'));
      receiver.script('/concurrency/jobs', { status: 200, delayMs: 400 });
      const viaQueue = (await stageEvent(ws2)).deliveryIds[0]!;
      // Duplicate jobs under distinct ids, bypassing job-id deduplication.
      for (let i = 0; i < 4; i += 1) {
        await outboundWebhookQueue().add(OUTBOUND_WEBHOOK_JOB, { deliveryId: viaQueue }, { jobId: `dup-${viaQueue}-${i}`, removeOnComplete: true });
      }
      const worker = await outboundWorker({ concurrency: 5 });
      await vi.waitFor(() => expect(worker.completed.filter((job) => job.deliveryId === viaQueue)).toHaveLength(4), WAIT);
      expect(receiver.at('/concurrency/jobs')).toHaveLength(1);
      expect(worker.completed.filter((job) => job.outcome === 'delivered')).toHaveLength(1);
    });

    it('a replayed or racing emission of the same message transition yields exactly one event', async () => {
      const ws = await connectedWorkspace();
      await createWebhook(ws, receiver.url('/uniq/transition'), ['message.delivered']);
      await processMeta(inboundBody(ws.phoneNumberId, 'seed').body);
      const message = await prisma().message.findFirstOrThrow({ where: { companyId: ws.companyId } });
      const events = app.get(OutboundWebhookEventsService);

      // Two racing transactions, then a sequential replay.
      await Promise.all([
        prisma().$transaction((tx) => events.stageMessageEvent(tx, 'message.delivered', message)),
        prisma().$transaction((tx) => events.stageMessageEvent(tx, 'message.delivered', message)),
      ]);
      const replay = await prisma().$transaction((tx) => events.stageMessageEvent(tx, 'message.delivered', message));

      expect(replay).toEqual({ eventId: null, deliveryIds: [] });
      expect(
        await prisma().outboundWebhookEvent.count({ where: { companyId: ws.companyId, eventType: 'message.delivered' } }),
      ).toBe(1);
      expect(await prisma().outboundWebhookDelivery.count({ where: { companyId: ws.companyId } })).toBe(1);
    });

    it('the database refuses duplicate delivery rows and duplicate event keys', async () => {
      const ws = await workspace();
      const hook = await createWebhook(ws, receiver.url('/uniq'));
      const staged = await stageEvent(ws);

      await expect(
        prisma().outboundWebhookDelivery.create({
          data: { organizationId: ws.organizationId, companyId: ws.companyId, eventId: staged.eventId!, subscriptionId: hook.id },
        }),
      ).rejects.toSatisfy((error: unknown) => error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002');

      const events = app.get(OutboundWebhookEventsService);
      const input = {
        organizationId: ws.organizationId,
        companyId: ws.companyId,
        type: 'message.received',
        idempotencyKey: `message.received:${randomUUID()}`,
        data: async () => ({}),
      };
      const first = await prisma().$transaction((tx) => events.stage(tx, input));
      const second = await prisma().$transaction((tx) => events.stage(tx, input));
      expect(first.deliveryIds).toHaveLength(1);
      expect(second).toEqual({ eventId: null, deliveryIds: [] });
      expect(await prisma().outboundWebhookEvent.count({ where: { idempotencyKey: input.idempotencyKey } })).toBe(1);
    });
  });

  // --- test webhook, retry API, sweep -------------------------------------------

  describe('operations', () => {
    it('send-test uses the real queue and worker pipeline with normal signing', async () => {
      const ws = await workspace();
      const hook = await createWebhook(ws, receiver.url('/ops/test'), ['message.read']);

      const res = await http().post(`/outbound-webhooks/${hook.id}/test`).set('Cookie', ws.cookie);
      expect(res.status).toBe(202);
      const { eventId, deliveryId } = res.body as { eventId: string; deliveryId: string };

      // Durable rows first, and a queued job carrying only the delivery id.
      expect(await prisma().outboundWebhookEvent.findUniqueOrThrow({ where: { id: eventId } })).toMatchObject({
        eventType: 'webhook.test',
        companyId: ws.companyId,
      });
      const job = await outboundWebhookQueue().getJob(buildOutboundWebhookJobId(deliveryId));
      expect(job?.data).toEqual({ deliveryId });
      expect(receiver.at('/ops/test')).toHaveLength(0);

      await outboundWorker();
      await vi.waitFor(() => expect(receiver.at('/ops/test')).toHaveLength(1), WAIT);
      const received = receiver.at('/ops/test')[0]!;
      expect(verifies(received, hook.secret)).toBe(true);
      expect(envelopeOf(received)).toMatchObject({
        version: '1',
        id: eventId,
        type: 'webhook.test',
        data: { organizationId: ws.organizationId, companyId: ws.companyId, webhookId: hook.id, message: 'CloudVision webhook test' },
      });
      await vi.waitFor(async () => expect((await delivery(deliveryId)).status).toBe('DELIVERED'), WAIT);

      // Only the tested subscription receives it; a disabled webhook cannot be tested.
      await http().patch(`/outbound-webhooks/${hook.id}`).set('Cookie', ws.cookie).send({ isActive: false });
      expect((await http().post(`/outbound-webhooks/${hook.id}/test`).set('Cookie', ws.cookie)).status).toBe(409);
    });

    it('lists and inspects deliveries, and retries a failed one with the same event id', async () => {
      const ws = await workspace();
      const hook = await createWebhook(ws, receiver.url('/ops/retry'));
      receiver.script('/ops/retry', { status: 400, body: 'bad' }, { status: 200 });
      const staged = await stageEvent(ws);
      const deliveryId = staged.deliveryIds[0]!;
      expect(await deliveryService.attempt(deliveryId)).toBe('failed');

      const list = await http().get(`/outbound-webhook-deliveries?subscriptionId=${hook.id}&status=FAILED`).set('Cookie', ws.cookie);
      expect(list.status).toBe(200);
      expect(list.body.deliveries).toEqual([
        expect.objectContaining({ id: deliveryId, eventId: staged.eventId, eventType: 'message.received', status: 'FAILED', responseStatus: 400 }),
      ]);
      const detail = await http().get(`/outbound-webhook-deliveries/${deliveryId}`).set('Cookie', ws.cookie);
      expect(detail.body.delivery).toMatchObject({ responseBodyPreview: 'bad', payload: { id: staged.eventId, type: 'message.received' } });

      const retried = await http().post(`/outbound-webhook-deliveries/${deliveryId}/retry`).set('Cookie', ws.cookie);
      expect(retried.status).toBe(202);
      expect(retried.body.delivery).toMatchObject({ status: 'PENDING', attemptCount: 0 });
      expect(await outboundWebhookQueue().getJob(buildOutboundWebhookJobId(deliveryId))).toBeTruthy();

      await outboundWorker();
      await vi.waitFor(async () => expect((await delivery(deliveryId)).status).toBe('DELIVERED'), WAIT);
      const requests = receiver.at('/ops/retry');
      expect(requests).toHaveLength(2);
      expect(requests.map((r) => r.headers['x-cloudvision-event-id'])).toEqual([staged.eventId, staged.eventId]);

      // Only FAILED/CANCELLED can be retried.
      expect((await http().post(`/outbound-webhook-deliveries/${deliveryId}/retry`).set('Cookie', ws.cookie)).status).toBe(409);
    });

    it('the recovery sweep re-enqueues a delivery whose job was lost (durable while the receiver or Redis was unavailable)', async () => {
      const ws = await workspace();
      await createWebhook(ws, receiver.url('/ops/sweep'));
      const lost = (await stageEvent(ws)).deliveryIds[0]!;
      const dueRetry = (await stageEvent(ws)).deliveryIds[0]!;
      await prisma().outboundWebhookDelivery.update({
        where: { id: dueRetry },
        data: { status: 'RETRYING', attemptCount: 1, nextAttemptAt: new Date(Date.now() - 1_000) },
      });
      expect(await outboundWebhookQueue().getJob(buildOutboundWebhookJobId(lost))).toBeUndefined();

      const sweep = await http()
        .post('/internal/outbound-webhooks/sweep')
        .set('authorization', `Bearer ${process.env.INTERNAL_WORKER_SECRET}`);
      expect(sweep.status).toBe(200);
      expect(sweep.body.enqueued).toBeGreaterThanOrEqual(2);
      expect(await outboundWebhookQueue().getJob(buildOutboundWebhookJobId(lost))).toBeTruthy();

      await outboundWorker();
      await vi.waitFor(async () => {
        expect((await delivery(lost)).status).toBe('DELIVERED');
        expect((await delivery(dueRetry)).status).toBe('DELIVERED');
      }, WAIT);
    });

    it('the internal delivery endpoints are worker-only', async () => {
      const id = randomUUID();
      expect((await http().post(`/internal/outbound-webhooks/deliveries/${id}/attempt`)).status).toBe(401);
      expect(
        (
          await http()
            .post(`/internal/outbound-webhooks/deliveries/${id}/attempt`)
            .set('authorization', `Bearer ${process.env.INTERNAL_WORKER_SECRET}`)
            .set('x-forwarded-for', '203.0.113.9')
        ).status,
      ).toBe(404);
      const direct = await http()
        .post(`/internal/outbound-webhooks/deliveries/${id}/attempt`)
        .set('authorization', `Bearer ${process.env.INTERNAL_WORKER_SECRET}`);
      expect(direct.body).toEqual({ ok: true, outcome: 'skipped' });
    });
  });

  // --- SSRF under the production destination policy ------------------------------

  describe('SSRF protection with the production policy', () => {
    const dns = new Map<string, ResolvedAddress[]>();
    let strictApp: INestApplication;

    beforeAll(async () => {
      strictApp = await createTestApp({
        metaClient: fakeMeta,
        outboundWebhookDestinationPolicy: {
          allowPrivateNetworks: false,
          lookup: async (hostname) => {
            const records = dns.get(hostname);
            if (!records) throw Object.assign(new Error('not found'), { code: 'ENOTFOUND' });
            return records;
          },
        },
      });
    });

    afterAll(async () => {
      await strictApp.close();
    });

    it('rejects localhost, private, link-local, metadata, credentialed and non-https destinations', async () => {
      dns.set('hooks.example.com', [{ address: '93.184.216.34', family: 4 }]);
      dns.set('internal-alias.example.com', [{ address: '10.20.30.40', family: 4 }]);
      const ws = await workspace('COMPANY_ADMIN', strictApp);

      const rejected = [
        'http://localhost:5678/webhook/cloudvision',
        'https://localhost/webhook',
        'https://127.0.0.1/webhook',
        'https://10.0.0.5/webhook',
        'https://172.20.0.4:4100/internal/campaigns/sweep',
        'https://192.168.1.10/webhook',
        'https://169.254.169.254/latest/meta-data/',
        'https://[::1]/webhook',
        'https://[fd00:ec2::254]/latest',
        'https://api/internal/outbound-webhooks/sweep',
        'https://user:pass@hooks.example.com/webhook',
        'http://hooks.example.com/webhook',
        'ftp://hooks.example.com/webhook',
        'https://internal-alias.example.com/webhook',
      ];
      for (const url of rejected) {
        const res = await http(strictApp).post('/outbound-webhooks').set('Cookie', ws.cookie).send({ url, events: ['message.received'] });
        expect(res.status, url).toBe(400);
      }
      expect(await getPrisma(strictApp).outboundWebhookSubscription.count({ where: { companyId: ws.companyId } })).toBe(0);

      const ok = await createWebhook(ws, 'https://hooks.example.com/webhook', ['message.received'], strictApp);
      const patch = await http(strictApp)
        .patch(`/outbound-webhooks/${ok.id}`)
        .set('Cookie', ws.cookie)
        .send({ url: 'https://192.168.0.10/webhook' });
      expect(patch.status).toBe(400);
    });

    it('re-checks DNS at delivery time: a host that now resolves privately (rebinding) is never contacted', async () => {
      dns.set('rebind.example.com', [{ address: '93.184.216.34', family: 4 }]);
      const ws = await workspace('COMPANY_ADMIN', strictApp);
      await createWebhook(ws, 'https://rebind.example.com/webhook', ['message.received'], strictApp);
      const strictDeliveries = strictApp.get(OutboundWebhookDeliveryService);

      // The attacker flips the record to loopback after the URL was accepted.
      dns.set('rebind.example.com', [{ address: '127.0.0.1', family: 4 }]);
      const blocked = (await stageEvent(ws, 'message.received', strictApp)).deliveryIds[0]!;
      const before = receiver.received.length;
      expect(await strictDeliveries.attempt(blocked)).toBe('failed');
      const row = await getPrisma(strictApp).outboundWebhookDelivery.findUniqueOrThrow({ where: { id: blocked } });
      expect(row.lastError).toMatch(/private or reserved/);
      expect(row.responseStatus).toBeNull();
      expect(receiver.received.length).toBe(before);

      // A resolution failure is transient, not permanent.
      dns.delete('rebind.example.com');
      const unresolved = (await stageEvent(ws, 'message.received', strictApp)).deliveryIds[0]!;
      expect(await strictDeliveries.attempt(unresolved)).toBe('retrying');
    });
  });
});
