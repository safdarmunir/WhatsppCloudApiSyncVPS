import { randomUUID, createHmac } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { INestApplication } from '@nestjs/common';
import { createTestApp, getPrisma, loginAndGetCookie, seedOrgWithUser, selectWorkspace } from './helpers';
import { FakeMetaGraphClient } from './fake-meta-graph-client';
import { closeWebhookQueue, deliverQueuedJobForBody } from './webhook-queue-harness';

/** A fresh 15-digit phone_number_id per call — every test run must use its
 * own value so re-running the suite never collides with rows a prior run
 * left in the shared test database. */
function uniquePhoneNumberId(): string {
  return randomUUID().replace(/\D/g, '').padEnd(15, '3').slice(0, 15);
}

function sign(rawBody: string): string {
  const secret = process.env.META_APP_SECRET!;
  return 'sha256=' + createHmac('sha256', secret).update(rawBody).digest('hex');
}

/**
 * Delivers a signed webhook, then plays the worker's part: the POST only
 * stores and enqueues, so the queued processing job (if one was enqueued) is
 * taken off the real queue and run through the worker-only execution
 * endpoint before the test inspects domain state.
 */
async function postWebhook(app: INestApplication, bodyObj: unknown, options: { signature?: string } = {}) {
  const raw = JSON.stringify(bodyObj);
  const signature = options.signature ?? sign(raw);
  const res = await request(app.getHttpServer())
    .post('/webhooks/meta/whatsapp')
    .set('Content-Type', 'application/json')
    .set('X-Hub-Signature-256', signature)
    .send(raw);
  if (res.status === 200) await deliverQueuedJobForBody(app, raw);
  return res;
}

function inboundMessagePayload(phoneNumberId: string, overrides: { waId?: string; messageId?: string } = {}) {
  const waId = overrides.waId ?? '15551230000';
  const messageId = overrides.messageId ?? `wamid.${randomUUID()}`;
  return {
    object: 'whatsapp_business_account',
    entry: [
      {
        id: 'waba-entry-id',
        changes: [
          {
            field: 'messages',
            value: {
              metadata: { phone_number_id: phoneNumberId },
              contacts: [{ wa_id: waId, profile: { name: 'Test Customer' } }],
              messages: [
                {
                  id: messageId,
                  from: waId,
                  timestamp: String(Math.floor(Date.now() / 1000)),
                  type: 'text',
                  text: { body: 'Hello, is this order ready?' },
                },
              ],
            },
          },
        ],
      },
    ],
  };
}

/**
 * Modeled on a real inbound WhatsApp Cloud API image-message payload
 * (message.type: "image"; image.id/mime_type/sha256 present, image.url a
 * temporary Meta-hosted link that Step 2 deliberately does not store).
 */
function inboundImageMessagePayload(
  phoneNumberId: string,
  overrides: { waId?: string; messageId?: string; caption?: string; mediaId?: string; mimeType?: string } = {},
) {
  const waId = overrides.waId ?? '15551230000';
  const messageId = overrides.messageId ?? `wamid.${randomUUID()}`;
  return {
    object: 'whatsapp_business_account',
    entry: [
      {
        id: 'waba-entry-id',
        changes: [
          {
            field: 'messages',
            value: {
              metadata: { phone_number_id: phoneNumberId },
              contacts: [{ wa_id: waId, profile: { name: 'Test Customer' } }],
              messages: [
                {
                  id: messageId,
                  from: waId,
                  timestamp: String(Math.floor(Date.now() / 1000)),
                  type: 'image',
                  image: {
                    id: overrides.mediaId ?? '1785012552492256',
                    mime_type: overrides.mimeType ?? 'image/jpeg',
                    sha256: '9TM6BeXtCLMxo/Q4X0X9v2p8f0k1s3d5g7h9j1k3l5m=',
                    ...(overrides.caption !== undefined ? { caption: overrides.caption } : {}),
                  },
                },
              ],
            },
          },
        ],
      },
    ],
  };
}

/**
 * Modeled on a real inbound WhatsApp Cloud API audio-message payload
 * (message.type: "audio"; audio.id/mime_type present — Meta's audio object
 * has no caption field, unlike image/video/document).
 */
function inboundAudioMessagePayload(
  phoneNumberId: string,
  overrides: { waId?: string; messageId?: string; mediaId?: string; mimeType?: string } = {},
) {
  const waId = overrides.waId ?? '15551230000';
  const messageId = overrides.messageId ?? `wamid.${randomUUID()}`;
  return {
    object: 'whatsapp_business_account',
    entry: [
      {
        id: 'waba-entry-id',
        changes: [
          {
            field: 'messages',
            value: {
              metadata: { phone_number_id: phoneNumberId },
              contacts: [{ wa_id: waId, profile: { name: 'Test Customer' } }],
              messages: [
                {
                  id: messageId,
                  from: waId,
                  timestamp: String(Math.floor(Date.now() / 1000)),
                  type: 'audio',
                  audio: {
                    id: overrides.mediaId ?? '1817847066257873',
                    mime_type: overrides.mimeType ?? 'audio/ogg; codecs=opus',
                  },
                },
              ],
            },
          },
        ],
      },
    ],
  };
}

/** A malformed `type: "audio"` message with no `audio` object at all — must land as UNKNOWN, not crash. */
function inboundMalformedAudioMessagePayload(phoneNumberId: string, overrides: { waId?: string; messageId?: string } = {}) {
  const waId = overrides.waId ?? '15551230000';
  const messageId = overrides.messageId ?? `wamid.${randomUUID()}`;
  return {
    object: 'whatsapp_business_account',
    entry: [
      {
        id: 'waba-entry-id',
        changes: [
          {
            field: 'messages',
            value: {
              metadata: { phone_number_id: phoneNumberId },
              contacts: [{ wa_id: waId, profile: { name: 'Test Customer' } }],
              messages: [
                {
                  id: messageId,
                  from: waId,
                  timestamp: String(Math.floor(Date.now() / 1000)),
                  type: 'audio',
                  // No `audio` field — simulates a malformed/unexpected payload shape.
                },
              ],
            },
          },
        ],
      },
    ],
  };
}

/** An unsupported message type (e.g. a sticker) — must still land as UNKNOWN, unchanged from today. */
function inboundStickerMessagePayload(phoneNumberId: string, overrides: { waId?: string; messageId?: string } = {}) {
  const waId = overrides.waId ?? '15551230000';
  const messageId = overrides.messageId ?? `wamid.${randomUUID()}`;
  return {
    object: 'whatsapp_business_account',
    entry: [
      {
        id: 'waba-entry-id',
        changes: [
          {
            field: 'messages',
            value: {
              metadata: { phone_number_id: phoneNumberId },
              contacts: [{ wa_id: waId, profile: { name: 'Test Customer' } }],
              messages: [
                {
                  id: messageId,
                  from: waId,
                  timestamp: String(Math.floor(Date.now() / 1000)),
                  type: 'sticker',
                  sticker: { id: 'sticker-media-id', mime_type: 'image/webp' },
                },
              ],
            },
          },
        ],
      },
    ],
  };
}

function statusUpdatePayload(phoneNumberId: string, metaMessageId: string, status: string) {
  return {
    object: 'whatsapp_business_account',
    entry: [
      {
        id: 'waba-entry-id',
        changes: [
          {
            field: 'messages',
            value: {
              metadata: { phone_number_id: phoneNumberId },
              statuses: [{ id: metaMessageId, status, timestamp: String(Math.floor(Date.now() / 1000)) }],
            },
          },
        ],
      },
    ],
  };
}

/**
 * `field: "message_template_status_update"` — unlike account_update/messages
 * changes, the owning WABA is the *entry's* `id`, not anything inside
 * `value` (see extractTemplateStatusUpdateEvents).
 */
function templateStatusUpdatePayload(
  wabaId: string,
  event: string,
  options: { metaTemplateId?: string; name?: string; language?: string; reason?: string } = {},
) {
  return {
    object: 'whatsapp_business_account',
    entry: [
      {
        id: wabaId,
        changes: [
          {
            field: 'message_template_status_update',
            value: {
              event,
              message_template_id: options.metaTemplateId,
              message_template_name: options.name,
              message_template_language: options.language,
              reason: options.reason,
            },
          },
        ],
      },
    ],
  };
}

function accountUpdatePayload(wabaId: string, event: string) {
  return {
    object: 'whatsapp_business_account',
    entry: [
      {
        id: 'waba-entry-id',
        changes: [
          {
            field: 'account_update',
            value: { event, waba_info: { waba_id: wabaId } },
          },
        ],
      },
    ],
  };
}

describe('Meta webhook: verification, signature, ingestion, inbox routing', () => {
  let app: INestApplication;
  let fakeMeta: FakeMetaGraphClient;

  beforeAll(async () => {
    fakeMeta = new FakeMetaGraphClient();
    app = await createTestApp({ metaClient: fakeMeta });
  });

  afterAll(async () => {
    await closeWebhookQueue();
    await app.close();
  });

  async function connectedCompany() {
    const prisma = getPrisma(app);
    const member = await seedOrgWithUser(prisma, 'COMPANY_ADMIN');
    const cookie = await loginAndGetCookie(app, member.email);
    await selectWorkspace(app, cookie, member.organizationId, member.companyId);

    const uniqueDigits = randomUUID().replace(/\D/g, '').padEnd(15, '7').slice(0, 15);
    // Manual setup verifies ownership with Meta — tell the double this
    // workspace legitimately owns the number it is about to claim.
    fakeMeta.registerWaba(`waba${uniqueDigits}`.slice(0, 15), [uniqueDigits]);
    await request(app.getHttpServer())
      .post('/whatsapp/connection/manual')
      .set('Cookie', cookie)
      .send({
        phoneNumberId: uniqueDigits,
        wabaId: `waba${uniqueDigits}`.slice(0, 15),
        accessToken: 'EAAG' + 'x'.repeat(40),
        webhookVerifyToken: 'a-verify-token-value',
      });

    return { ...member, cookie, phoneNumberId: uniqueDigits };
  }

  describe('GET verification handshake', () => {
    it('echoes hub.challenge when mode and token match', async () => {
      const res = await request(app.getHttpServer())
        .get('/webhooks/meta/whatsapp')
        .query({ 'hub.mode': 'subscribe', 'hub.verify_token': 'test-webhook-verify-token', 'hub.challenge': 'challenge-123' });
      expect(res.status).toBe(200);
      expect(res.text).toBe('challenge-123');
    });

    it('rejects with 403 when the verify token is wrong', async () => {
      const res = await request(app.getHttpServer())
        .get('/webhooks/meta/whatsapp')
        .query({ 'hub.mode': 'subscribe', 'hub.verify_token': 'wrong-token', 'hub.challenge': 'challenge-123' });
      expect(res.status).toBe(403);
    });

    it('rejects with 403 when hub.mode is not "subscribe"', async () => {
      const res = await request(app.getHttpServer())
        .get('/webhooks/meta/whatsapp')
        .query({ 'hub.mode': 'unsubscribe', 'hub.verify_token': 'test-webhook-verify-token', 'hub.challenge': 'challenge-123' });
      expect(res.status).toBe(403);
    });
  });

  describe('POST signature validation', () => {
    it('rejects a request with no signature header', async () => {
      const res = await request(app.getHttpServer())
        .post('/webhooks/meta/whatsapp')
        .set('Content-Type', 'application/json')
        .send(JSON.stringify(inboundMessagePayload(uniquePhoneNumberId())));
      expect(res.status).toBe(401);
    });

    it('rejects a request with an incorrect signature', async () => {
      const res = await postWebhook(app, inboundMessagePayload(uniquePhoneNumberId()), {
        signature: 'sha256=' + 'a'.repeat(64),
      });
      expect(res.status).toBe(401);
    });

    it('accepts a request with a correctly computed signature', async () => {
      const res = await postWebhook(app, inboundMessagePayload(uniquePhoneNumberId()));
      expect(res.status).toBe(200);
      expect(res.body.status).toBe('accepted');
    });
  });

  describe('Idempotent durable storage', () => {
    it('stores every verified payload in MetaWebhookEvent keyed by content digest', async () => {
      const prisma = getPrisma(app);
      const phoneNumberId = uniquePhoneNumberId();
      const payload = inboundMessagePayload(phoneNumberId);
      const res = await postWebhook(app, payload);
      expect(res.status).toBe(200);

      const events = await prisma.metaWebhookEvent.findMany({ where: { metaPhoneNumberId: phoneNumberId } });
      expect(events).toHaveLength(1);
      expect(events[0]!.status).toBe('PROCESSED');
    });

    it('a byte-identical retry of the same payload is a safe no-op, not a duplicate row', async () => {
      const prisma = getPrisma(app);
      const phoneNumberId = uniquePhoneNumberId();
      const payload = inboundMessagePayload(phoneNumberId);

      const first = await postWebhook(app, payload);
      const second = await postWebhook(app, payload);

      expect(first.status).toBe(200);
      expect(first.body.status).toBe('accepted');
      expect(second.status).toBe(200);
      expect(second.body.status).toBe('duplicate');

      const events = await prisma.metaWebhookEvent.findMany({ where: { metaPhoneNumberId: phoneNumberId } });
      expect(events).toHaveLength(1);
    });
  });

  describe('Tenant routing and inbound message storage', () => {
    it('routes an inbound message to the workspace owning that phone_number_id and stores it idempotently', async () => {
      const company = await connectedCompany();
      const messageId = `wamid.${randomUUID()}`;
      const payload = inboundMessagePayload(company.phoneNumberId, { messageId });

      const res = await postWebhook(app, payload);
      expect(res.status).toBe(200);

      const prisma = getPrisma(app);
      const message = await prisma.message.findFirst({
        where: { organizationId: company.organizationId, companyId: company.companyId, metaMessageId: messageId },
        include: { conversation: true, contact: true },
      });
      expect(message).toBeTruthy();
      expect(message!.direction).toBe('INBOUND');
      expect(message!.body).toBe('Hello, is this order ready?');
      expect(message!.contact.waId).toBe('15551230000');
      expect(message!.contact.displayName).toBe('Test Customer');
      expect(message!.contact.lastMessageAt).toBeTruthy();
      expect(message!.conversation.lastInboundAt).toBeTruthy();
      expect(message!.conversation.unreadCount).toBe(1);

      // Re-delivering the exact same message id/content is a no-op — no duplicate Message row.
      await postWebhook(app, payload);
      const messages = await prisma.message.findMany({
        where: { organizationId: company.organizationId, companyId: company.companyId, metaMessageId: messageId },
      });
      expect(messages).toHaveLength(1);
    });

    it('silently accepts (and durably stores) a payload for an unknown phone_number_id without crashing', async () => {
      const phoneNumberId = uniquePhoneNumberId();
      const res = await postWebhook(app, inboundMessagePayload(phoneNumberId));
      expect(res.status).toBe(200);
      expect(res.body.status).toBe('accepted');

      const prisma = getPrisma(app);
      const event = await prisma.metaWebhookEvent.findFirst({ where: { metaPhoneNumberId: phoneNumberId } });
      expect(event).toBeTruthy();
      expect(event!.organizationId).toBeNull();
      expect(event!.status).toBe('PROCESSED');
    });

    it('applies a delivery status update to the matching outbound message, forward-only', async () => {
      const company = await connectedCompany();
      const prisma = getPrisma(app);
      const contact = await prisma.contact.create({
        data: { organizationId: company.organizationId, companyId: company.companyId, waId: '15559998888' },
      });
      const connection = await prisma.whatsAppConnection.findUniqueOrThrow({
        where: { organizationId_companyId: { organizationId: company.organizationId, companyId: company.companyId } },
      });
      const conversation = await prisma.conversation.create({
        data: {
          organizationId: company.organizationId,
          companyId: company.companyId,
          connectionId: connection.id,
          contactId: contact.id,
        },
      });
      const metaMessageId = `wamid.${randomUUID()}`;
      await prisma.message.create({
        data: {
          organizationId: company.organizationId,
          companyId: company.companyId,
          conversationId: conversation.id,
          contactId: contact.id,
          direction: 'OUTBOUND',
          type: 'TEXT',
          status: 'SENT',
          metaMessageId,
          body: 'Thanks for reaching out!',
        },
      });

      const deliveredRes = await postWebhook(app, statusUpdatePayload(company.phoneNumberId, metaMessageId, 'delivered'));
      expect(deliveredRes.status).toBe(200);
      let updated = await prisma.message.findFirst({ where: { metaMessageId } });
      expect(updated!.status).toBe('DELIVERED');
      expect(updated!.deliveredAt).toBeTruthy();

      const readRes = await postWebhook(app, statusUpdatePayload(company.phoneNumberId, metaMessageId, 'read'));
      expect(readRes.status).toBe(200);
      updated = await prisma.message.findFirst({ where: { metaMessageId } });
      expect(updated!.status).toBe('READ');
      expect(updated!.readAt).toBeTruthy();

      // An out-of-order "delivered" arriving after "read" must not regress the status.
      await postWebhook(app, statusUpdatePayload(company.phoneNumberId, metaMessageId, 'delivered'));
      updated = await prisma.message.findFirst({ where: { metaMessageId } });
      expect(updated!.status).toBe('READ');
    });
  });

  describe('Inbound image messages (Step 2 — media data model)', () => {
    it('a text message still creates a TEXT row with no media fields set', async () => {
      const company = await connectedCompany();
      const messageId = `wamid.${randomUUID()}`;
      const res = await postWebhook(app, inboundMessagePayload(company.phoneNumberId, { messageId }));
      expect(res.status).toBe(200);

      const prisma = getPrisma(app);
      const message = await prisma.message.findFirst({ where: { metaMessageId: messageId } });
      expect(message!.type).toBe('TEXT');
      expect(message!.body).toBe('Hello, is this order ready?');
      expect(message!.mediaId).toBeNull();
      expect(message!.mimeType).toBeNull();
      expect(message!.caption).toBeNull();
    });

    it('an image message creates an IMAGE row with mediaId/mimeType saved and body null', async () => {
      const company = await connectedCompany();
      const messageId = `wamid.${randomUUID()}`;
      const res = await postWebhook(
        app,
        inboundImageMessagePayload(company.phoneNumberId, { messageId, mediaId: '1785012552492256', mimeType: 'image/jpeg' }),
      );
      expect(res.status).toBe(200);

      const prisma = getPrisma(app);
      const message = await prisma.message.findFirst({ where: { metaMessageId: messageId } });
      expect(message).toBeTruthy();
      expect(message!.type).toBe('IMAGE');
      expect(message!.mediaId).toBe('1785012552492256');
      expect(message!.mimeType).toBe('image/jpeg');
      expect(message!.body).toBeNull();
    });

    it('saves image.caption when the sender attaches one', async () => {
      const company = await connectedCompany();
      const messageId = `wamid.${randomUUID()}`;
      const res = await postWebhook(
        app,
        inboundImageMessagePayload(company.phoneNumberId, { messageId, caption: 'Here is the receipt' }),
      );
      expect(res.status).toBe(200);

      const prisma = getPrisma(app);
      const message = await prisma.message.findFirst({ where: { metaMessageId: messageId } });
      expect(message!.caption).toBe('Here is the receipt');
    });

    it('a missing caption is stored as null, not an empty string', async () => {
      const company = await connectedCompany();
      const messageId = `wamid.${randomUUID()}`;
      const res = await postWebhook(app, inboundImageMessagePayload(company.phoneNumberId, { messageId }));
      expect(res.status).toBe(200);

      const prisma = getPrisma(app);
      const message = await prisma.message.findFirst({ where: { metaMessageId: messageId } });
      expect(message!.caption).toBeNull();
    });

    it('an unsupported message type (e.g. sticker) still becomes UNKNOWN with no media fields set', async () => {
      const company = await connectedCompany();
      const messageId = `wamid.${randomUUID()}`;
      const res = await postWebhook(app, inboundStickerMessagePayload(company.phoneNumberId, { messageId }));
      expect(res.status).toBe(200);

      const prisma = getPrisma(app);
      const message = await prisma.message.findFirst({ where: { metaMessageId: messageId } });
      expect(message!.type).toBe('UNKNOWN');
      expect(message!.mediaId).toBeNull();
      expect(message!.mimeType).toBeNull();
      expect(message!.caption).toBeNull();
    });

    it('routes an image message to the owning workspace and is tenant-isolated like any other message', async () => {
      const companyA = await connectedCompany();
      const companyB = await connectedCompany();
      const messageId = `wamid.${randomUUID()}`;

      const res = await postWebhook(app, inboundImageMessagePayload(companyA.phoneNumberId, { messageId }));
      expect(res.status).toBe(200);

      const prisma = getPrisma(app);
      const messageForA = await prisma.message.findFirst({
        where: { organizationId: companyA.organizationId, companyId: companyA.companyId, metaMessageId: messageId },
      });
      expect(messageForA).toBeTruthy();
      expect(messageForA!.type).toBe('IMAGE');

      const messageForB = await prisma.message.findFirst({
        where: { organizationId: companyB.organizationId, companyId: companyB.companyId, metaMessageId: messageId },
      });
      expect(messageForB).toBeNull();
    });

    it('a byte-identical retry of the same image payload is a safe no-op, not a duplicate row', async () => {
      const company = await connectedCompany();
      const messageId = `wamid.${randomUUID()}`;
      const payload = inboundImageMessagePayload(company.phoneNumberId, { messageId });

      const first = await postWebhook(app, payload);
      const second = await postWebhook(app, payload);
      expect(first.status).toBe(200);
      expect(first.body.status).toBe('accepted');
      expect(second.status).toBe(200);
      expect(second.body.status).toBe('duplicate');

      const prisma = getPrisma(app);
      const messages = await prisma.message.findMany({
        where: { organizationId: company.organizationId, companyId: company.companyId, metaMessageId: messageId },
      });
      expect(messages).toHaveLength(1);
      expect(messages[0]!.type).toBe('IMAGE');
    });
  });

  describe('Inbound audio messages (Step 5 — voice note / audio support)', () => {
    it('an audio message creates an AUDIO row with mediaId/mimeType saved and body/caption null', async () => {
      const company = await connectedCompany();
      const messageId = `wamid.${randomUUID()}`;
      const res = await postWebhook(
        app,
        inboundAudioMessagePayload(company.phoneNumberId, { messageId, mediaId: '1817847066257873', mimeType: 'audio/ogg; codecs=opus' }),
      );
      expect(res.status).toBe(200);

      const prisma = getPrisma(app);
      const message = await prisma.message.findFirst({ where: { metaMessageId: messageId } });
      expect(message).toBeTruthy();
      expect(message!.type).toBe('AUDIO');
      expect(message!.mediaId).toBe('1817847066257873');
      expect(message!.mimeType).toBe('audio/ogg; codecs=opus');
      expect(message!.body).toBeNull();
      expect(message!.caption).toBeNull();
    });

    it('a malformed audio message (type "audio" with no audio object) is handled safely and lands as UNKNOWN', async () => {
      const company = await connectedCompany();
      const messageId = `wamid.${randomUUID()}`;
      const res = await postWebhook(app, inboundMalformedAudioMessagePayload(company.phoneNumberId, { messageId }));
      expect(res.status).toBe(200);
      expect(res.body.status).toBe('accepted');

      const prisma = getPrisma(app);
      const message = await prisma.message.findFirst({ where: { metaMessageId: messageId } });
      expect(message!.type).toBe('UNKNOWN');
      expect(message!.mediaId).toBeNull();
    });

    it('routes an audio message to the owning workspace and is tenant-isolated like any other message', async () => {
      const companyA = await connectedCompany();
      const companyB = await connectedCompany();
      const messageId = `wamid.${randomUUID()}`;

      const res = await postWebhook(app, inboundAudioMessagePayload(companyA.phoneNumberId, { messageId }));
      expect(res.status).toBe(200);

      const prisma = getPrisma(app);
      const messageForA = await prisma.message.findFirst({
        where: { organizationId: companyA.organizationId, companyId: companyA.companyId, metaMessageId: messageId },
      });
      expect(messageForA).toBeTruthy();
      expect(messageForA!.type).toBe('AUDIO');

      const messageForB = await prisma.message.findFirst({
        where: { organizationId: companyB.organizationId, companyId: companyB.companyId, metaMessageId: messageId },
      });
      expect(messageForB).toBeNull();
    });

    it('a byte-identical retry of the same audio payload is a safe no-op, not a duplicate row', async () => {
      const company = await connectedCompany();
      const messageId = `wamid.${randomUUID()}`;
      const payload = inboundAudioMessagePayload(company.phoneNumberId, { messageId });

      const first = await postWebhook(app, payload);
      const second = await postWebhook(app, payload);
      expect(first.status).toBe(200);
      expect(first.body.status).toBe('accepted');
      expect(second.status).toBe(200);
      expect(second.body.status).toBe('duplicate');

      const prisma = getPrisma(app);
      const messages = await prisma.message.findMany({
        where: { organizationId: company.organizationId, companyId: company.companyId, metaMessageId: messageId },
      });
      expect(messages).toHaveLength(1);
      expect(messages[0]!.type).toBe('AUDIO');
    });

    it('existing TEXT and IMAGE webhook processing remains unaffected by audio support', async () => {
      const company = await connectedCompany();
      const textMessageId = `wamid.${randomUUID()}`;
      const imageMessageId = `wamid.${randomUUID()}`;

      const textRes = await postWebhook(app, inboundMessagePayload(company.phoneNumberId, { messageId: textMessageId }));
      const imageRes = await postWebhook(app, inboundImageMessagePayload(company.phoneNumberId, { messageId: imageMessageId }));
      expect(textRes.status).toBe(200);
      expect(imageRes.status).toBe(200);

      const prisma = getPrisma(app);
      const textMessage = await prisma.message.findFirst({ where: { metaMessageId: textMessageId } });
      const imageMessage = await prisma.message.findFirst({ where: { metaMessageId: imageMessageId } });
      expect(textMessage!.type).toBe('TEXT');
      expect(textMessage!.body).toBe('Hello, is this order ready?');
      expect(imageMessage!.type).toBe('IMAGE');
      expect(imageMessage!.mediaId).toBe('1785012552492256');
    });
  });

  describe('account_update / PARTNER_ADDED — Meta-hosted Embedded Signup completion signal', () => {
    it('bumps lastWebhookAt on the matching connection when PARTNER_ADDED arrives for its WABA', async () => {
      const company = await connectedCompany();
      const wabaId = `waba${company.phoneNumberId}`.slice(0, 15);

      const res = await postWebhook(app, accountUpdatePayload(wabaId, 'PARTNER_ADDED'));
      expect(res.status).toBe(200);

      const prisma = getPrisma(app);
      const connection = await prisma.whatsAppConnection.findUnique({
        where: { organizationId_companyId: { organizationId: company.organizationId, companyId: company.companyId } },
      });
      expect(connection!.lastWebhookAt).toBeTruthy();

      const event = await prisma.metaWebhookEvent.findFirst({
        where: { organizationId: company.organizationId, companyId: company.companyId },
        orderBy: { receivedAt: 'desc' },
      });
      expect(event).toBeTruthy();
      expect(event!.status).toBe('PROCESSED');
    });

    it('safely stores (and does not crash on) a PARTNER_ADDED event for a WABA with no matching connection yet', async () => {
      const unknownWabaId = randomUUID().replace(/\D/g, '').padEnd(15, '4').slice(0, 15);
      const res = await postWebhook(app, accountUpdatePayload(unknownWabaId, 'PARTNER_ADDED'));
      expect(res.status).toBe(200);
      expect(res.body.status).toBe('accepted');
    });

    it('ignores account_update events that are not PARTNER_ADDED', async () => {
      const company = await connectedCompany();
      const wabaId = `waba${company.phoneNumberId}`.slice(0, 15);
      const prisma = getPrisma(app);
      const before = await prisma.whatsAppConnection.findUnique({
        where: { organizationId_companyId: { organizationId: company.organizationId, companyId: company.companyId } },
      });

      const res = await postWebhook(app, accountUpdatePayload(wabaId, 'SOME_OTHER_EVENT'));
      expect(res.status).toBe(200);

      const after = await prisma.whatsAppConnection.findUnique({
        where: { organizationId_companyId: { organizationId: company.organizationId, companyId: company.companyId } },
      });
      expect(after!.lastWebhookAt?.getTime() ?? null).toBe(before!.lastWebhookAt?.getTime() ?? null);
    });
  });

  describe('message_template_status_update — template approval/rejection sync', () => {
    it('an APPROVED event flips the template to APPROVED, making it immediately available to the campaign builder via GET /templates', async () => {
      const company = await connectedCompany();
      const wabaId = `waba${company.phoneNumberId}`.slice(0, 15);
      const prisma = getPrisma(app);
      const connection = await prisma.whatsAppConnection.findUnique({
        where: { organizationId_companyId: { organizationId: company.organizationId, companyId: company.companyId } },
      });
      const metaTemplateId = `meta-tpl-${randomUUID()}`;
      await prisma.whatsAppTemplate.create({
        data: {
          organizationId: company.organizationId,
          companyId: company.companyId,
          connectionId: connection!.id,
          metaTemplateId,
          name: 'webhook_approved_tpl',
          language: 'en_US',
          category: 'UTILITY',
          status: 'PENDING',
          components: [{ type: 'BODY', text: 'Hello' }],
          lastSyncedAt: new Date(),
        },
      });

      const res = await postWebhook(app, templateStatusUpdatePayload(wabaId, 'APPROVED', { metaTemplateId }));
      expect(res.status).toBe(200);

      const updated = await prisma.whatsAppTemplate.findFirst({ where: { metaTemplateId } });
      expect(updated!.status).toBe('APPROVED');

      // GET /templates is exactly what the WhatsApp campaign builder reads
      // its selectable-template list from (filtering client-side on
      // status === 'APPROVED') — no separate wiring needed for a
      // newly-approved template to show up there.
      const listRes = await request(app.getHttpServer()).get('/templates').set('Cookie', company.cookie);
      const found = (listRes.body.templates as Array<{ metaTemplateId: string; status: string }>).find(
        (t) => t.metaTemplateId === metaTemplateId,
      );
      expect(found?.status).toBe('APPROVED');
    });

    it('a REJECTED event stores the exact rejection reason', async () => {
      const company = await connectedCompany();
      const wabaId = `waba${company.phoneNumberId}`.slice(0, 15);
      const prisma = getPrisma(app);
      const connection = await prisma.whatsAppConnection.findUnique({
        where: { organizationId_companyId: { organizationId: company.organizationId, companyId: company.companyId } },
      });
      const metaTemplateId = `meta-tpl-${randomUUID()}`;
      await prisma.whatsAppTemplate.create({
        data: {
          organizationId: company.organizationId,
          companyId: company.companyId,
          connectionId: connection!.id,
          metaTemplateId,
          name: 'webhook_rejected_tpl',
          language: 'en_US',
          category: 'MARKETING',
          status: 'PENDING',
          components: [{ type: 'BODY', text: 'Hello' }],
          lastSyncedAt: new Date(),
        },
      });

      const res = await postWebhook(
        app,
        templateStatusUpdatePayload(wabaId, 'REJECTED', { metaTemplateId, reason: 'Sample content violates policy.' }),
      );
      expect(res.status).toBe(200);

      const updated = await prisma.whatsAppTemplate.findFirst({ where: { metaTemplateId } });
      expect(updated!.status).toBe('REJECTED');
      expect(updated!.statusReason).toBe('Sample content violates policy.');
    });

    it('matches by name+language when the local row has no metaTemplateId yet', async () => {
      const company = await connectedCompany();
      const wabaId = `waba${company.phoneNumberId}`.slice(0, 15);
      const prisma = getPrisma(app);
      const connection = await prisma.whatsAppConnection.findUnique({
        where: { organizationId_companyId: { organizationId: company.organizationId, companyId: company.companyId } },
      });
      await prisma.whatsAppTemplate.create({
        data: {
          organizationId: company.organizationId,
          companyId: company.companyId,
          connectionId: connection!.id,
          metaTemplateId: null,
          name: 'name_match_tpl',
          language: 'en_US',
          category: 'UTILITY',
          status: 'SUBMITTING',
          components: [{ type: 'BODY', text: 'Hello' }],
          lastSyncedAt: new Date(),
        },
      });

      const res = await postWebhook(
        app,
        templateStatusUpdatePayload(wabaId, 'APPROVED', { name: 'name_match_tpl', language: 'en_US' }),
      );
      expect(res.status).toBe(200);

      const updated = await prisma.whatsAppTemplate.findFirst({
        where: { organizationId: company.organizationId, companyId: company.companyId, name: 'name_match_tpl' },
      });
      expect(updated!.status).toBe('APPROVED');
    });

    it('safely no-ops for a WABA with no matching connection', async () => {
      const unknownWabaId = randomUUID().replace(/\D/g, '').padEnd(15, '9').slice(0, 15);
      const res = await postWebhook(app, templateStatusUpdatePayload(unknownWabaId, 'APPROVED', { metaTemplateId: 'x' }));
      expect(res.status).toBe(200);
      expect(res.body.status).toBe('accepted');
    });
  });
});
