import { randomUUID, createHmac } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { INestApplication } from '@nestjs/common';
import { hashPassword, type MembershipRole } from '@cloudvision/shared';
import {
  MetaApiError,
  type CreatedTemplateResult,
  type ExchangedToken,
  type MediaFile,
  type MetaGraphClient,
  type PhoneNumberDetails,
  type RemoteTemplate,
  type SendMessageResult,
  type UploadableFile,
  type UploadedMedia,
} from '../src/whatsapp/meta-graph-client';
import { RateLimitGuard } from '../src/common/rate-limit.guard';
import {
  createTestApp,
  getPrisma,
  loginAndGetCookie,
  seedOrgWithUser,
  selectWorkspace,
  TEST_PASSWORD,
  type SeededMember,
} from './helpers';
import { closeWebhookQueue, deliverQueuedJobForBody } from './webhook-queue-harness';

/** Phone numbers the fixtures below legitimately own — see the fake's
 * listPhoneNumbers. */
const ownedPhoneNumberIds: string[] = [];

class FakeMetaGraphClient implements MetaGraphClient {
  public sendTextCalls: Array<{ phoneNumberId: string; to: string; body: string }> = [];
  public shouldFail = false;

  public async getPhoneNumberDetails(): Promise<PhoneNumberDetails> {
    return { id: 'unused' };
  }

  public async exchangeCodeForToken(): Promise<ExchangedToken> {
    return { accessToken: 'unused' };
  }

  public async listTemplates(): Promise<RemoteTemplate[]> {
    return [];
  }

  public async sendTemplateMessage(): Promise<SendMessageResult> {
    return { metaMessageId: `wamid.${randomUUID()}` };
  }

  public async sendTextMessage(phoneNumberId: string, _accessToken: string, to: string, body: string): Promise<SendMessageResult> {
    this.sendTextCalls.push({ phoneNumberId, to, body });
    if (this.shouldFail) throw new Error('Meta rejected this text message.');
    return { metaMessageId: `wamid.${randomUUID()}` };
  }

  public async listPhoneNumbers(): Promise<PhoneNumberDetails[]> {
    // Manual setup now verifies with Meta that the claimed number really
    // belongs to the claimed WABA. This file only uses a connection as a
    // fixture, so the double reports the numbers its own fixtures created.
    // The verification logic itself is covered by
    // whatsapp-manual-verification.test.ts.
    return ownedPhoneNumberIds.map((id) => ({ id }));
  }

  public async subscribeAppToWaba(): Promise<void> {
    // no-op
  }

  public async registerPhoneNumber(): Promise<void> {
    // no-op
  }

  public async createTemplate(): Promise<CreatedTemplateResult> {
    return { id: 'unused' };
  }

  public async getTemplate(): Promise<RemoteTemplate> {
    return { id: 'unused', name: 'unused', language: 'unused', components: [] };
  }

  public mediaCalls: Array<{ mediaId: string; accessToken: string }> = [];
  public mediaResult: MediaFile = { data: Buffer.from('fake-jpeg-bytes'), mimeType: 'image/jpeg' };
  public mediaShouldFail = false;

  public async getMedia(mediaId: string, accessToken: string): Promise<MediaFile> {
    this.mediaCalls.push({ mediaId, accessToken });
    if (this.mediaShouldFail) {
      throw new MetaApiError('Meta could not find this media.', 404);
    }
    return this.mediaResult;
  }

  public uploadMediaCalls: Array<{ phoneNumberId: string; accessToken: string; file: UploadableFile }> = [];
  public uploadMediaResult: UploadedMedia = { mediaId: 'uploaded-media-id' };
  public uploadMediaShouldFail = false;

  public async uploadMedia(phoneNumberId: string, accessToken: string, file: UploadableFile): Promise<UploadedMedia> {
    this.uploadMediaCalls.push({ phoneNumberId, accessToken, file });
    if (this.uploadMediaShouldFail) {
      throw new MetaApiError('Meta rejected this upload.', 400);
    }
    return this.uploadMediaResult;
  }

  public sendImageCalls: Array<{ phoneNumberId: string; to: string; mediaId: string; caption?: string | null }> = [];
  public sendImageShouldFail = false;

  public async sendImageMessage(
    phoneNumberId: string,
    _accessToken: string,
    to: string,
    mediaId: string,
    caption?: string | null,
  ): Promise<SendMessageResult> {
    this.sendImageCalls.push({ phoneNumberId, to, mediaId, caption });
    if (this.sendImageShouldFail) {
      throw new MetaApiError('Meta rejected this image message.', 400);
    }
    return { metaMessageId: `wamid.${randomUUID()}` };
  }

  public sendAudioCalls: Array<{ phoneNumberId: string; to: string; mediaId: string }> = [];
  public sendAudioShouldFail = false;

  public async sendAudioMessage(
    phoneNumberId: string,
    _accessToken: string,
    to: string,
    mediaId: string,
  ): Promise<SendMessageResult> {
    this.sendAudioCalls.push({ phoneNumberId, to, mediaId });
    if (this.sendAudioShouldFail) {
      throw new MetaApiError('Meta rejected this audio message.', 400);
    }
    return { metaMessageId: `wamid.${randomUUID()}` };
  }
}

function sign(rawBody: string): string {
  return 'sha256=' + createHmac('sha256', process.env.META_APP_SECRET!).update(rawBody).digest('hex');
}

/**
 * Delivers a signed webhook, then plays the worker's part: the POST only
 * stores and enqueues, so the queued processing job is run through the
 * worker-only execution endpoint before the test inspects domain state.
 */
async function postWebhook(app: INestApplication, bodyObj: unknown) {
  const raw = JSON.stringify(bodyObj);
  const res = await request(app.getHttpServer())
    .post('/webhooks/meta/whatsapp')
    .set('Content-Type', 'application/json')
    .set('X-Hub-Signature-256', sign(raw))
    .send(raw);
  if (res.status === 200) await deliverQueuedJobForBody(app, raw);
  return res;
}

/** A Meta delivery-status callback for one outbound message. */
function statusWebhookPayload(phoneNumberId: string, metaMessageId: string, status: 'sent' | 'delivered' | 'read' | 'failed') {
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

function inboundMessagePayload(phoneNumberId: string, waId: string, body: string) {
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
                  id: `wamid.${randomUUID()}`,
                  from: waId,
                  timestamp: String(Math.floor(Date.now() / 1000)),
                  type: 'text',
                  text: { body },
                },
              ],
            },
          },
        ],
      },
    ],
  };
}

describe('Inbox: conversations, messages, reply', () => {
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

  afterEach(() => {
    RateLimitGuard.resetForTests();
    fakeMeta.shouldFail = false;
    fakeMeta.sendTextCalls = [];
    fakeMeta.mediaCalls = [];
    fakeMeta.mediaShouldFail = false;
    fakeMeta.mediaResult = { data: Buffer.from('fake-jpeg-bytes'), mimeType: 'image/jpeg' };
    fakeMeta.uploadMediaCalls = [];
    fakeMeta.uploadMediaShouldFail = false;
    fakeMeta.uploadMediaResult = { mediaId: 'uploaded-media-id' };
    fakeMeta.sendImageCalls = [];
    fakeMeta.sendImageShouldFail = false;
    fakeMeta.sendAudioCalls = [];
    fakeMeta.sendAudioShouldFail = false;
  });

  async function addCompanyMember(organizationId: string, companyId: string, role: MembershipRole) {
    const prisma = getPrisma(app);
    const suffix = randomUUID();
    const email = `member-${suffix}@example.com`;
    const passwordHash = await hashPassword(TEST_PASSWORD);
    const user = await prisma.user.create({ data: { email, passwordHash, displayName: 'Member User' } });
    const orgMembership = await prisma.organizationMembership.create({
      data: { organizationId, userId: user.id, role, status: 'ACTIVE' },
    });
    await prisma.companyMembership.create({
      data: { organizationId, companyId, organizationMembershipId: orgMembership.id, userId: user.id, role, status: 'ACTIVE' },
    });
    const cookie = await loginAndGetCookie(app, email);
    await selectWorkspace(app, cookie, organizationId, companyId);
    return { email, cookie };
  }

  async function connectedCompanyWithInboundMessage(): Promise<SeededMember & { cookie: string; phoneNumberId: string; waId: string; conversationId: string }> {
    const prisma = getPrisma(app);
    const member = await seedOrgWithUser(prisma, 'COMPANY_ADMIN');
    const cookie = await loginAndGetCookie(app, member.email);
    await selectWorkspace(app, cookie, member.organizationId, member.companyId);

    const uniqueDigits = randomUUID().replace(/\D/g, '').padEnd(15, '9').slice(0, 15);
    ownedPhoneNumberIds.push(uniqueDigits);
    await request(app.getHttpServer())
      .post('/whatsapp/connection/manual')
      .set('Cookie', cookie)
      .send({
        phoneNumberId: uniqueDigits,
        wabaId: `waba${uniqueDigits}`.slice(0, 15),
        accessToken: 'EAAG' + 'x'.repeat(40),
        webhookVerifyToken: 'a-verify-token-value',
      });

    const waId = `1555${uniqueDigits}`.slice(0, 15);
    await postWebhook(app, inboundMessagePayload(uniqueDigits, waId, 'Hi, I need help with my order.'));

    const prisma2 = getPrisma(app);
    const conversation = await prisma2.conversation.findFirstOrThrow({
      where: { organizationId: member.organizationId, companyId: member.companyId },
    });

    return { ...member, cookie, phoneNumberId: uniqueDigits, waId, conversationId: conversation.id };
  }

  it('lists conversations for the workspace, most recent first, with the customer-service window flag', async () => {
    const company = await connectedCompanyWithInboundMessage();
    const res = await request(app.getHttpServer()).get('/inbox/conversations').set('Cookie', company.cookie);

    expect(res.status).toBe(200);
    expect(res.body.conversations).toHaveLength(1);
    expect(res.body.conversations[0].contactWaId).toBe(company.waId);
    expect(res.body.conversations[0].customerServiceWindowOpen).toBe(true);
    expect(res.body.conversations[0].unreadCount).toBe(1);
  });

  it('lists messages for a conversation in chronological order', async () => {
    const company = await connectedCompanyWithInboundMessage();
    const res = await request(app.getHttpServer())
      .get(`/inbox/conversations/${company.conversationId}/messages`)
      .set('Cookie', company.cookie);

    expect(res.status).toBe(200);
    expect(res.body.messages).toHaveLength(1);
    expect(res.body.messages[0].direction).toBe('INBOUND');
    expect(res.body.messages[0].body).toBe('Hi, I need help with my order.');
  });

  it('AGENT can send a free-form reply while the 24-hour window is open, and it is saved with the Meta message id', async () => {
    const company = await connectedCompanyWithInboundMessage();
    const agent = await addCompanyMember(company.organizationId, company.companyId, 'AGENT');

    const res = await request(app.getHttpServer())
      .post(`/inbox/conversations/${company.conversationId}/reply`)
      .set('Cookie', agent.cookie)
      .send({ body: 'Sure, let me check that for you.' });

    expect(res.status).toBe(200);
    expect(res.body.message.status).toBe('SENT');
    expect(res.body.message.direction).toBe('OUTBOUND');
    expect(res.body.message.metaMessageId).toBeTruthy();
    expect(fakeMeta.sendTextCalls).toHaveLength(1);
    expect(fakeMeta.sendTextCalls[0]!.to).toBe(company.waId);
    expect(fakeMeta.sendTextCalls[0]!.body).toBe('Sure, let me check that for you.');

    const prisma = getPrisma(app);
    // The durable origin is written by the send path itself.
    const stored = await prisma.message.findUniqueOrThrow({ where: { id: res.body.message.id } });
    expect(stored.source).toBe('HUMAN_INBOX');
    const contact = await prisma.contact.findFirst({
      where: { organizationId: company.organizationId, companyId: company.companyId, waId: company.waId },
    });
    expect(contact!.lastMessageAt).toBeTruthy();
    expect(contact!.lastContactedAt).toBeTruthy();
  });

  it('VIEWER can read the inbox but cannot send a reply', async () => {
    const company = await connectedCompanyWithInboundMessage();
    const viewer = await addCompanyMember(company.organizationId, company.companyId, 'VIEWER');

    const listRes = await request(app.getHttpServer()).get('/inbox/conversations').set('Cookie', viewer.cookie);
    expect(listRes.status).toBe(200);

    const replyRes = await request(app.getHttpServer())
      .post(`/inbox/conversations/${company.conversationId}/reply`)
      .set('Cookie', viewer.cookie)
      .send({ body: 'This should be blocked.' });
    expect(replyRes.status).toBe(403);
    expect(fakeMeta.sendTextCalls).toHaveLength(0);
  });

  it('blocks a free-form reply once the 24-hour customer-service window has closed', async () => {
    const company = await connectedCompanyWithInboundMessage();
    const prisma = getPrisma(app);
    await prisma.conversation.update({
      where: { id: company.conversationId },
      data: { lastInboundAt: new Date(Date.now() - 25 * 60 * 60 * 1000) },
    });

    const res = await request(app.getHttpServer())
      .post(`/inbox/conversations/${company.conversationId}/reply`)
      .set('Cookie', company.cookie)
      .send({ body: 'Too late to send this as free-form text.' });

    expect(res.status).toBe(403);
    expect(fakeMeta.sendTextCalls).toHaveLength(0);
  });

  it('POST /inbox/messages (message a number) records a teammate origin', async () => {
    const company = await connectedCompanyWithInboundMessage();
    const res = await request(app.getHttpServer())
      .post('/inbox/messages')
      .set('Cookie', company.cookie)
      .send({ to: `+${company.waId}`, body: 'Following up on your question.' });
    expect(res.status).toBe(200);
    const stored = await getPrisma(app).message.findUniqueOrThrow({ where: { id: res.body.message.id } });
    expect(stored).toMatchObject({ direction: 'OUTBOUND', source: 'HUMAN_INBOX', status: 'SENT' });
  });

  it('a retried reply with the same clientRequestId is not sent twice', async () => {
    const company = await connectedCompanyWithInboundMessage();
    const clientRequestId = randomUUID();
    const body = { body: 'Idempotent reply text.', clientRequestId };

    const first = await request(app.getHttpServer())
      .post(`/inbox/conversations/${company.conversationId}/reply`)
      .set('Cookie', company.cookie)
      .send(body);
    const second = await request(app.getHttpServer())
      .post(`/inbox/conversations/${company.conversationId}/reply`)
      .set('Cookie', company.cookie)
      .send(body);

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(second.body.message.id).toBe(first.body.message.id);
    expect(fakeMeta.sendTextCalls).toHaveLength(1);
    // The Inbox reconciles its optimistic bubble by this key, so it is echoed back.
    expect(first.body.message.clientRequestId).toBe(clientRequestId);
    expect(second.body.message.clientRequestId).toBe(clientRequestId);
    const stored = await getPrisma(app).message.findUniqueOrThrow({ where: { id: first.body.message.id } });
    expect(stored).toMatchObject({ clientRequestId, source: 'HUMAN_INBOX', status: 'SENT' });
  });

  it('lists messages with their clientRequestId so a poll can reconcile an optimistic send', async () => {
    const company = await connectedCompanyWithInboundMessage();
    const clientRequestId = randomUUID();
    await request(app.getHttpServer())
      .post(`/inbox/conversations/${company.conversationId}/reply`)
      .set('Cookie', company.cookie)
      .send({ body: 'Seen by the poll.', clientRequestId });

    const list = await request(app.getHttpServer())
      .get(`/inbox/conversations/${company.conversationId}/messages`)
      .set('Cookie', company.cookie);
    expect(list.status).toBe(200);
    const outbound = list.body.messages.filter((m: { direction: string }) => m.direction === 'OUTBOUND');
    expect(outbound).toEqual([expect.objectContaining({ body: 'Seen by the poll.', clientRequestId })]);
    const inbound = list.body.messages.filter((m: { direction: string }) => m.direction === 'INBOUND');
    expect(inbound.every((m: { clientRequestId: string | null }) => m.clientRequestId === null)).toBe(true);
  });

  it('rejects an empty reply body', async () => {
    const company = await connectedCompanyWithInboundMessage();
    const res = await request(app.getHttpServer())
      .post(`/inbox/conversations/${company.conversationId}/reply`)
      .set('Cookie', company.cookie)
      .send({ body: '' });
    expect(res.status).toBe(400);
  });

  it('a workspace cannot list or reply to another workspace\'s conversation (tenant isolation)', async () => {
    const companyA = await connectedCompanyWithInboundMessage();
    const companyB = await connectedCompanyWithInboundMessage();

    const messagesRes = await request(app.getHttpServer())
      .get(`/inbox/conversations/${companyA.conversationId}/messages`)
      .set('Cookie', companyB.cookie);
    expect(messagesRes.status).toBe(404);

    const replyRes = await request(app.getHttpServer())
      .post(`/inbox/conversations/${companyA.conversationId}/reply`)
      .set('Cookie', companyB.cookie)
      .send({ body: 'Should not be allowed.' });
    expect(replyRes.status).toBe(404);

    const listRes = await request(app.getHttpServer()).get('/inbox/conversations').set('Cookie', companyB.cookie);
    const ids = listRes.body.conversations.map((c: { id: string }) => c.id);
    expect(ids).not.toContain(companyA.conversationId);
  });

  describe('GET /inbox/conversations/:id/message-statuses', () => {
    async function sendReply(company: { cookie: string; conversationId: string }, body: string) {
      const res = await request(app.getHttpServer())
        .post(`/inbox/conversations/${company.conversationId}/reply`)
        .set('Cookie', company.cookie)
        .send({ body, clientRequestId: randomUUID() });
      expect(res.status).toBe(200);
      return res.body.message as { id: string; metaMessageId: string; clientRequestId: string };
    }

    function statuses(company: { cookie: string; conversationId: string }, ids: string[] | string) {
      return request(app.getHttpServer())
        .get(`/inbox/conversations/${company.conversationId}/message-statuses`)
        .query({ ids: Array.isArray(ids) ? ids.join(',') : ids })
        .set('Cookie', company.cookie);
    }

    it('follows a message SENT → DELIVERED → READ as Meta reports it, with only status fields', async () => {
      const company = await connectedCompanyWithInboundMessage();
      const sent = await sendReply(company, 'Your order has shipped.');

      const first = await statuses(company, [sent.id]);
      expect(first.status).toBe(200);
      expect(first.body.statuses).toEqual([
        { id: sent.id, status: 'SENT', updatedAt: expect.any(String), clientRequestId: sent.clientRequestId },
      ]);
      // A status poll never carries message content.
      expect(Object.keys(first.body.statuses[0]).sort()).toEqual(['clientRequestId', 'id', 'status', 'updatedAt']);

      await postWebhook(app, statusWebhookPayload(company.phoneNumberId, sent.metaMessageId, 'delivered'));
      expect((await statuses(company, [sent.id])).body.statuses[0].status).toBe('DELIVERED');

      await postWebhook(app, statusWebhookPayload(company.phoneNumberId, sent.metaMessageId, 'read'));
      expect((await statuses(company, [sent.id])).body.statuses[0].status).toBe('READ');

      // A late, out-of-order "delivered" never rolls READ back.
      await postWebhook(app, statusWebhookPayload(company.phoneNumberId, sent.metaMessageId, 'delivered'));
      expect((await statuses(company, [sent.id])).body.statuses[0].status).toBe('READ');
    });

    it('reports two messages in different states independently', async () => {
      const company = await connectedCompanyWithInboundMessage();
      const a = await sendReply(company, 'First');
      const b = await sendReply(company, 'Second');
      await postWebhook(app, statusWebhookPayload(company.phoneNumberId, a.metaMessageId, 'read'));

      const res = await statuses(company, [a.id, b.id]);
      const byId = Object.fromEntries(res.body.statuses.map((row: { id: string; status: string }) => [row.id, row.status]));
      expect(byId).toEqual({ [a.id]: 'READ', [b.id]: 'SENT' });
    });

    it('never returns another workspace\'s messages (tenant isolation)', async () => {
      const companyA = await connectedCompanyWithInboundMessage();
      const companyB = await connectedCompanyWithInboundMessage();
      const aMessage = await sendReply(companyA, 'Private to A');

      // B cannot use A's conversation…
      const foreignConversation = await request(app.getHttpServer())
        .get(`/inbox/conversations/${companyA.conversationId}/message-statuses`)
        .query({ ids: aMessage.id })
        .set('Cookie', companyB.cookie);
      expect(foreignConversation.status).toBe(404);

      // …nor ask its own conversation about A's message id.
      const foreignId = await statuses(companyB, [aMessage.id]);
      expect(foreignId.status).toBe(200);
      expect(foreignId.body.statuses).toEqual([]);
    });

    it('only answers for messages in the requested conversation', async () => {
      const company = await connectedCompanyWithInboundMessage();
      const sent = await sendReply(company, 'In this thread');
      const prisma = getPrisma(app);
      const conversation = await prisma.conversation.findUniqueOrThrow({ where: { id: company.conversationId } });
      const otherContact = await prisma.contact.create({
        data: { organizationId: company.organizationId, companyId: company.companyId, waId: `1999${Date.now()}`.slice(0, 15) },
      });
      const other = await prisma.conversation.create({
        data: {
          organizationId: company.organizationId,
          companyId: company.companyId,
          contactId: otherContact.id,
          connectionId: conversation.connectionId,
        },
      });

      const res = await request(app.getHttpServer())
        .get(`/inbox/conversations/${other.id}/message-statuses`)
        .query({ ids: sent.id })
        .set('Cookie', company.cookie);
      expect(res.status).toBe(200);
      expect(res.body.statuses).toEqual([]);
    });

    it('rejects a missing, malformed or oversized id list', async () => {
      const company = await connectedCompanyWithInboundMessage();
      expect((await statuses(company, '')).status).toBe(400);
      expect((await statuses(company, 'not-a-uuid')).status).toBe(400);
      const tooMany = Array.from({ length: 21 }, () => randomUUID());
      expect((await statuses(company, tooMany)).status).toBe(400);
      // Repeating one id does not count against the cap.
      const same = randomUUID();
      expect((await statuses(company, Array.from({ length: 30 }, () => same))).status).toBe(200);
    });

    it('is readable by a VIEWER, like the rest of the inbox', async () => {
      const company = await connectedCompanyWithInboundMessage();
      const sent = await sendReply(company, 'Visible to viewers');
      const viewer = await addCompanyMember(company.organizationId, company.companyId, 'VIEWER');
      const res = await statuses({ cookie: viewer.cookie, conversationId: company.conversationId }, [sent.id]);
      expect(res.status).toBe(200);
      expect(res.body.statuses[0].status).toBe('SENT');
    });
  });

  async function connectedCompanyWithInboundImageMessage(
    options: { caption?: string | null } = {},
  ): Promise<SeededMember & { cookie: string; conversationId: string; messageId: string }> {
    const company = await connectedCompanyWithInboundMessage();
    const prisma = getPrisma(app);
    const conversation = await prisma.conversation.findUniqueOrThrow({ where: { id: company.conversationId } });
    const image = await prisma.message.create({
      data: {
        organizationId: company.organizationId,
        companyId: company.companyId,
        conversationId: conversation.id,
        contactId: conversation.contactId,
        direction: 'INBOUND',
        type: 'IMAGE',
        status: 'RECEIVED',
        metaMessageId: `wamid.${randomUUID()}`,
        mediaId: '1817847066257873',
        mimeType: 'image/jpeg',
        caption: options.caption ?? null,
      },
    });
    return { ...company, messageId: image.id };
  }

  describe('GET /inbox/messages/:messageId/media — Step 3 image display', () => {
    it('retrieves an IMAGE message using the stored mediaId and the connection\'s decrypted access token', async () => {
      const company = await connectedCompanyWithInboundImageMessage();

      const res = await request(app.getHttpServer())
        .get(`/inbox/messages/${company.messageId}/media`)
        .set('Cookie', company.cookie);

      expect(res.status).toBe(200);
      expect(res.header['content-type']).toBe('image/jpeg');
      expect(fakeMeta.mediaCalls).toHaveLength(1);
      expect(fakeMeta.mediaCalls[0]!.mediaId).toBe('1817847066257873');
      expect(fakeMeta.mediaCalls[0]!.accessToken).toBeTruthy();
    });

    it('a workspace cannot retrieve another workspace\'s image media (tenant isolation)', async () => {
      const companyA = await connectedCompanyWithInboundImageMessage();
      const companyB = await connectedCompanyWithInboundMessage();

      const res = await request(app.getHttpServer())
        .get(`/inbox/messages/${companyA.messageId}/media`)
        .set('Cookie', companyB.cookie);

      expect(res.status).toBe(404);
      expect(fakeMeta.mediaCalls).toHaveLength(0);
    });

    it('returns 404 for a non-image message (e.g. TEXT)', async () => {
      const company = await connectedCompanyWithInboundMessage();
      const prisma = getPrisma(app);
      const textMessage = await prisma.message.findFirstOrThrow({
        where: { organizationId: company.organizationId, companyId: company.companyId, type: 'TEXT' },
      });

      const res = await request(app.getHttpServer())
        .get(`/inbox/messages/${textMessage.id}/media`)
        .set('Cookie', company.cookie);

      expect(res.status).toBe(404);
      expect(fakeMeta.mediaCalls).toHaveLength(0);
    });

    it('returns 404 for a nonexistent messageId', async () => {
      const company = await connectedCompanyWithInboundMessage();

      const res = await request(app.getHttpServer())
        .get(`/inbox/messages/${randomUUID()}/media`)
        .set('Cookie', company.cookie);

      expect(res.status).toBe(404);
    });

    it('returns 404 when Meta cannot resolve the media (e.g. expired/invalid mediaId)', async () => {
      const company = await connectedCompanyWithInboundImageMessage();
      fakeMeta.mediaShouldFail = true;

      const res = await request(app.getHttpServer())
        .get(`/inbox/messages/${company.messageId}/media`)
        .set('Cookie', company.cookie);

      expect(res.status).toBe(404);
    });

    it('includes caption in MessageSummary when present, and null when absent', async () => {
      const withCaption = await connectedCompanyWithInboundImageMessage({ caption: 'Here is the receipt' });
      const captionRes = await request(app.getHttpServer())
        .get(`/inbox/conversations/${withCaption.conversationId}/messages`)
        .set('Cookie', withCaption.cookie);
      expect(captionRes.status).toBe(200);
      const imageMessage = captionRes.body.messages.find((m: { id: string }) => m.id === withCaption.messageId);
      expect(imageMessage.type).toBe('IMAGE');
      expect(imageMessage.caption).toBe('Here is the receipt');

      const withoutCaption = await connectedCompanyWithInboundImageMessage();
      const noCaptionRes = await request(app.getHttpServer())
        .get(`/inbox/conversations/${withoutCaption.conversationId}/messages`)
        .set('Cookie', withoutCaption.cookie);
      const noCaptionMessage = noCaptionRes.body.messages.find((m: { id: string }) => m.id === withoutCaption.messageId);
      expect(noCaptionMessage.caption).toBeNull();
    });

    it('existing TEXT message behavior is unaffected — body, type, and null caption', async () => {
      const company = await connectedCompanyWithInboundMessage();
      const res = await request(app.getHttpServer())
        .get(`/inbox/conversations/${company.conversationId}/messages`)
        .set('Cookie', company.cookie);

      expect(res.status).toBe(200);
      expect(res.body.messages).toHaveLength(1);
      expect(res.body.messages[0].type).toBe('TEXT');
      expect(res.body.messages[0].body).toBe('Hi, I need help with my order.');
      expect(res.body.messages[0].caption).toBeNull();
    });
  });

  describe('POST /inbox/conversations/:conversationId/image — Step 4 outgoing image send', () => {
    const jpegBuffer = Buffer.from('fake-jpeg-bytes');

    it('uploads then sends an image, saving the outbound Message as IMAGE with mediaId/mimeType/status SENT', async () => {
      const company = await connectedCompanyWithInboundMessage();

      const res = await request(app.getHttpServer())
        .post(`/inbox/conversations/${company.conversationId}/image`)
        .set('Cookie', company.cookie)
        .attach('file', jpegBuffer, { filename: 'photo.jpg', contentType: 'image/jpeg' });

      expect(res.status).toBe(200);
      expect(res.body.message.type).toBe('IMAGE');
      expect((await getPrisma(app).message.findUniqueOrThrow({ where: { id: res.body.message.id } })).source).toBe('HUMAN_INBOX');
      expect(res.body.message.status).toBe('SENT');
      expect(res.body.message.direction).toBe('OUTBOUND');
      expect(res.body.message.metaMessageId).toBeTruthy();

      expect(fakeMeta.uploadMediaCalls).toHaveLength(1);
      expect(fakeMeta.uploadMediaCalls[0]!.phoneNumberId).toBe(company.phoneNumberId);
      expect(fakeMeta.uploadMediaCalls[0]!.file.mimeType).toBe('image/jpeg');
      expect(fakeMeta.uploadMediaCalls[0]!.file.buffer.equals(jpegBuffer)).toBe(true);
      expect(fakeMeta.sendImageCalls).toHaveLength(1);
      expect(fakeMeta.sendImageCalls[0]!.mediaId).toBe('uploaded-media-id');
      expect(fakeMeta.sendImageCalls[0]!.to).toBe(company.waId);

      const prisma = getPrisma(app);
      const stored = await prisma.message.findUniqueOrThrow({ where: { id: res.body.message.id } });
      expect(stored.mediaId).toBe('uploaded-media-id');
      expect(stored.mimeType).toBe('image/jpeg');
    });

    it('saves the caption when provided', async () => {
      const company = await connectedCompanyWithInboundMessage();

      const res = await request(app.getHttpServer())
        .post(`/inbox/conversations/${company.conversationId}/image`)
        .set('Cookie', company.cookie)
        .attach('file', jpegBuffer, { filename: 'photo.jpg', contentType: 'image/jpeg' })
        .field('caption', 'Here is the invoice');

      expect(res.status).toBe(200);
      expect(res.body.message.caption).toBe('Here is the invoice');
      expect(fakeMeta.sendImageCalls[0]!.caption).toBe('Here is the invoice');
    });

    it('a Meta upload failure results in a FAILED message, not SENT', async () => {
      const company = await connectedCompanyWithInboundMessage();
      fakeMeta.uploadMediaShouldFail = true;

      const res = await request(app.getHttpServer())
        .post(`/inbox/conversations/${company.conversationId}/image`)
        .set('Cookie', company.cookie)
        .attach('file', jpegBuffer, { filename: 'photo.jpg', contentType: 'image/jpeg' });

      expect(res.status).toBe(409);
      expect(fakeMeta.sendImageCalls).toHaveLength(0);

      const prisma = getPrisma(app);
      const failed = await prisma.message.findFirstOrThrow({
        where: { organizationId: company.organizationId, companyId: company.companyId, type: 'IMAGE' },
      });
      expect(failed.status).toBe('FAILED');
      expect(failed.mediaId).toBeNull();
      expect(failed.safeErrorMessage).toBeTruthy();
    });

    it('a Meta send failure (after a successful upload) results in a FAILED message, not SENT', async () => {
      const company = await connectedCompanyWithInboundMessage();
      fakeMeta.sendImageShouldFail = true;

      const res = await request(app.getHttpServer())
        .post(`/inbox/conversations/${company.conversationId}/image`)
        .set('Cookie', company.cookie)
        .attach('file', jpegBuffer, { filename: 'photo.jpg', contentType: 'image/jpeg' });

      expect(res.status).toBe(409);
      expect(fakeMeta.uploadMediaCalls).toHaveLength(1);

      const prisma = getPrisma(app);
      const failed = await prisma.message.findFirstOrThrow({
        where: { organizationId: company.organizationId, companyId: company.companyId, type: 'IMAGE' },
      });
      expect(failed.status).toBe('FAILED');
      // The row must never surface as sent, even though Meta already
      // consumed a media id for the upload before the send call failed.
      expect(failed.mediaId).toBeNull();
    });

    it('a workspace cannot send an image into another workspace\'s conversation (tenant isolation)', async () => {
      const companyA = await connectedCompanyWithInboundMessage();
      const companyB = await connectedCompanyWithInboundMessage();

      const res = await request(app.getHttpServer())
        .post(`/inbox/conversations/${companyA.conversationId}/image`)
        .set('Cookie', companyB.cookie)
        .attach('file', jpegBuffer, { filename: 'photo.jpg', contentType: 'image/jpeg' });

      expect(res.status).toBe(404);
      expect(fakeMeta.uploadMediaCalls).toHaveLength(0);
    });

    it('rejects a non-image file with 400 and never calls Meta', async () => {
      const company = await connectedCompanyWithInboundMessage();

      const res = await request(app.getHttpServer())
        .post(`/inbox/conversations/${company.conversationId}/image`)
        .set('Cookie', company.cookie)
        .attach('file', Buffer.from('not an image'), { filename: 'notes.txt', contentType: 'text/plain' });

      expect(res.status).toBe(400);
      expect(fakeMeta.uploadMediaCalls).toHaveLength(0);
    });

    it('rejects a file larger than 5 MB with 400 and never calls Meta', async () => {
      const company = await connectedCompanyWithInboundMessage();
      const oversized = Buffer.alloc(5 * 1024 * 1024 + 1);

      const res = await request(app.getHttpServer())
        .post(`/inbox/conversations/${company.conversationId}/image`)
        .set('Cookie', company.cookie)
        .attach('file', oversized, { filename: 'huge.jpg', contentType: 'image/jpeg' });

      expect(res.status).toBe(400);
      expect(fakeMeta.uploadMediaCalls).toHaveLength(0);
    });

    it('rejects an empty file with 400', async () => {
      const company = await connectedCompanyWithInboundMessage();

      const res = await request(app.getHttpServer())
        .post(`/inbox/conversations/${company.conversationId}/image`)
        .set('Cookie', company.cookie)
        .attach('file', Buffer.alloc(0), { filename: 'empty.jpg', contentType: 'image/jpeg' });

      expect(res.status).toBe(400);
    });

    it('blocks an image send once the 24-hour customer-service window has closed', async () => {
      const company = await connectedCompanyWithInboundMessage();
      const prisma = getPrisma(app);
      await prisma.conversation.update({
        where: { id: company.conversationId },
        data: { lastInboundAt: new Date(Date.now() - 25 * 60 * 60 * 1000) },
      });

      const res = await request(app.getHttpServer())
        .post(`/inbox/conversations/${company.conversationId}/image`)
        .set('Cookie', company.cookie)
        .attach('file', jpegBuffer, { filename: 'photo.jpg', contentType: 'image/jpeg' });

      expect(res.status).toBe(403);
      expect(fakeMeta.uploadMediaCalls).toHaveLength(0);
    });

    it('VIEWER cannot send an image', async () => {
      const company = await connectedCompanyWithInboundMessage();
      const viewer = await addCompanyMember(company.organizationId, company.companyId, 'VIEWER');

      const res = await request(app.getHttpServer())
        .post(`/inbox/conversations/${company.conversationId}/image`)
        .set('Cookie', viewer.cookie)
        .attach('file', jpegBuffer, { filename: 'photo.jpg', contentType: 'image/jpeg' });

      expect(res.status).toBe(403);
      expect(fakeMeta.uploadMediaCalls).toHaveLength(0);
    });

    it('existing text sending is unaffected by the image-send code path', async () => {
      const company = await connectedCompanyWithInboundMessage();

      const res = await request(app.getHttpServer())
        .post(`/inbox/conversations/${company.conversationId}/reply`)
        .set('Cookie', company.cookie)
        .send({ body: 'Still works exactly as before.' });

      expect(res.status).toBe(200);
      expect(res.body.message.type).toBe('TEXT');
      expect(res.body.message.status).toBe('SENT');
      expect(fakeMeta.uploadMediaCalls).toHaveLength(0);
      expect(fakeMeta.sendImageCalls).toHaveLength(0);
    });
  });

  describe('POST /inbox/conversations/:conversationId/audio — Step 5 outgoing audio send', () => {
    const oggBuffer = Buffer.from('fake-ogg-opus-bytes');

    it('uploads then sends an audio message, saving the outbound Message as AUDIO with mediaId/mimeType/status SENT', async () => {
      const company = await connectedCompanyWithInboundMessage();

      const res = await request(app.getHttpServer())
        .post(`/inbox/conversations/${company.conversationId}/audio`)
        .set('Cookie', company.cookie)
        .attach('file', oggBuffer, { filename: 'voice-note.ogg', contentType: 'audio/ogg' });

      expect(res.status).toBe(200);
      expect(res.body.message.type).toBe('AUDIO');
      expect((await getPrisma(app).message.findUniqueOrThrow({ where: { id: res.body.message.id } })).source).toBe('HUMAN_INBOX');
      expect(res.body.message.status).toBe('SENT');
      expect(res.body.message.direction).toBe('OUTBOUND');
      expect(res.body.message.metaMessageId).toBeTruthy();

      expect(fakeMeta.uploadMediaCalls).toHaveLength(1);
      expect(fakeMeta.uploadMediaCalls[0]!.phoneNumberId).toBe(company.phoneNumberId);
      expect(fakeMeta.uploadMediaCalls[0]!.file.mimeType).toBe('audio/ogg');
      expect(fakeMeta.uploadMediaCalls[0]!.file.buffer.equals(oggBuffer)).toBe(true);
      expect(fakeMeta.sendAudioCalls).toHaveLength(1);
      expect(fakeMeta.sendAudioCalls[0]!.mediaId).toBe('uploaded-media-id');
      expect(fakeMeta.sendAudioCalls[0]!.to).toBe(company.waId);

      const prisma = getPrisma(app);
      const stored = await prisma.message.findUniqueOrThrow({ where: { id: res.body.message.id } });
      expect(stored.mediaId).toBe('uploaded-media-id');
      expect(stored.mimeType).toBe('audio/ogg');
      expect(stored.caption).toBeNull();
    });

    it('a Meta upload failure results in a FAILED message, not SENT', async () => {
      const company = await connectedCompanyWithInboundMessage();
      fakeMeta.uploadMediaShouldFail = true;

      const res = await request(app.getHttpServer())
        .post(`/inbox/conversations/${company.conversationId}/audio`)
        .set('Cookie', company.cookie)
        .attach('file', oggBuffer, { filename: 'voice-note.ogg', contentType: 'audio/ogg' });

      expect(res.status).toBe(409);
      expect(fakeMeta.sendAudioCalls).toHaveLength(0);

      const prisma = getPrisma(app);
      const failed = await prisma.message.findFirstOrThrow({
        where: { organizationId: company.organizationId, companyId: company.companyId, type: 'AUDIO' },
      });
      expect(failed.status).toBe('FAILED');
      expect(failed.mediaId).toBeNull();
      expect(failed.safeErrorMessage).toBeTruthy();
    });

    it('a Meta send failure (after a successful upload) results in a FAILED message, not SENT', async () => {
      const company = await connectedCompanyWithInboundMessage();
      fakeMeta.sendAudioShouldFail = true;

      const res = await request(app.getHttpServer())
        .post(`/inbox/conversations/${company.conversationId}/audio`)
        .set('Cookie', company.cookie)
        .attach('file', oggBuffer, { filename: 'voice-note.ogg', contentType: 'audio/ogg' });

      expect(res.status).toBe(409);
      expect(fakeMeta.uploadMediaCalls).toHaveLength(1);

      const prisma = getPrisma(app);
      const failed = await prisma.message.findFirstOrThrow({
        where: { organizationId: company.organizationId, companyId: company.companyId, type: 'AUDIO' },
      });
      expect(failed.status).toBe('FAILED');
      expect(failed.mediaId).toBeNull();
    });

    it('a workspace cannot send audio into another workspace\'s conversation (tenant isolation)', async () => {
      const companyA = await connectedCompanyWithInboundMessage();
      const companyB = await connectedCompanyWithInboundMessage();

      const res = await request(app.getHttpServer())
        .post(`/inbox/conversations/${companyA.conversationId}/audio`)
        .set('Cookie', companyB.cookie)
        .attach('file', oggBuffer, { filename: 'voice-note.ogg', contentType: 'audio/ogg' });

      expect(res.status).toBe(404);
      expect(fakeMeta.uploadMediaCalls).toHaveLength(0);
    });

    it('rejects an unsupported audio MIME type (e.g. browser-recorded audio/webm) with 400 and never calls Meta', async () => {
      const company = await connectedCompanyWithInboundMessage();

      const res = await request(app.getHttpServer())
        .post(`/inbox/conversations/${company.conversationId}/audio`)
        .set('Cookie', company.cookie)
        .attach('file', Buffer.from('fake-webm-bytes'), { filename: 'recording.webm', contentType: 'audio/webm' });

      expect(res.status).toBe(400);
      expect(fakeMeta.uploadMediaCalls).toHaveLength(0);
    });

    it('rejects a non-audio file with 400', async () => {
      const company = await connectedCompanyWithInboundMessage();

      const res = await request(app.getHttpServer())
        .post(`/inbox/conversations/${company.conversationId}/audio`)
        .set('Cookie', company.cookie)
        .attach('file', Buffer.from('not audio'), { filename: 'notes.txt', contentType: 'text/plain' });

      expect(res.status).toBe(400);
      expect(fakeMeta.uploadMediaCalls).toHaveLength(0);
    });

    it('rejects a file larger than 16 MB with 400 and never calls Meta', async () => {
      const company = await connectedCompanyWithInboundMessage();
      const oversized = Buffer.alloc(16 * 1024 * 1024 + 1);

      const res = await request(app.getHttpServer())
        .post(`/inbox/conversations/${company.conversationId}/audio`)
        .set('Cookie', company.cookie)
        .attach('file', oversized, { filename: 'huge.ogg', contentType: 'audio/ogg' });

      expect(res.status).toBe(400);
      expect(fakeMeta.uploadMediaCalls).toHaveLength(0);
    });

    it('rejects an empty file with 400', async () => {
      const company = await connectedCompanyWithInboundMessage();

      const res = await request(app.getHttpServer())
        .post(`/inbox/conversations/${company.conversationId}/audio`)
        .set('Cookie', company.cookie)
        .attach('file', Buffer.alloc(0), { filename: 'empty.ogg', contentType: 'audio/ogg' });

      expect(res.status).toBe(400);
    });

    it('blocks an audio send once the 24-hour customer-service window has closed', async () => {
      const company = await connectedCompanyWithInboundMessage();
      const prisma = getPrisma(app);
      await prisma.conversation.update({
        where: { id: company.conversationId },
        data: { lastInboundAt: new Date(Date.now() - 25 * 60 * 60 * 1000) },
      });

      const res = await request(app.getHttpServer())
        .post(`/inbox/conversations/${company.conversationId}/audio`)
        .set('Cookie', company.cookie)
        .attach('file', oggBuffer, { filename: 'voice-note.ogg', contentType: 'audio/ogg' });

      expect(res.status).toBe(403);
      expect(fakeMeta.uploadMediaCalls).toHaveLength(0);
    });

    it('VIEWER cannot send audio', async () => {
      const company = await connectedCompanyWithInboundMessage();
      const viewer = await addCompanyMember(company.organizationId, company.companyId, 'VIEWER');

      const res = await request(app.getHttpServer())
        .post(`/inbox/conversations/${company.conversationId}/audio`)
        .set('Cookie', viewer.cookie)
        .attach('file', oggBuffer, { filename: 'voice-note.ogg', contentType: 'audio/ogg' });

      expect(res.status).toBe(403);
      expect(fakeMeta.uploadMediaCalls).toHaveLength(0);
    });

    it('a retried audio send with the same clientRequestId is not sent twice (idempotency)', async () => {
      const company = await connectedCompanyWithInboundMessage();
      const clientRequestId = randomUUID();

      const first = await request(app.getHttpServer())
        .post(`/inbox/conversations/${company.conversationId}/audio`)
        .set('Cookie', company.cookie)
        .field('clientRequestId', clientRequestId)
        .attach('file', oggBuffer, { filename: 'voice-note.ogg', contentType: 'audio/ogg' });
      const second = await request(app.getHttpServer())
        .post(`/inbox/conversations/${company.conversationId}/audio`)
        .set('Cookie', company.cookie)
        .field('clientRequestId', clientRequestId)
        .attach('file', oggBuffer, { filename: 'voice-note.ogg', contentType: 'audio/ogg' });

      expect(first.status).toBe(200);
      expect(second.status).toBe(200);
      expect(second.body.message.id).toBe(first.body.message.id);
      expect(fakeMeta.uploadMediaCalls).toHaveLength(1);
      expect(fakeMeta.sendAudioCalls).toHaveLength(1);
    });

    it('an AUDIO message is retrievable through the (now-generalized) GET /inbox/messages/:messageId/media endpoint', async () => {
      const company = await connectedCompanyWithInboundMessage();
      fakeMeta.mediaResult = { data: Buffer.from('fake-ogg-bytes'), mimeType: 'audio/ogg' };

      const sendRes = await request(app.getHttpServer())
        .post(`/inbox/conversations/${company.conversationId}/audio`)
        .set('Cookie', company.cookie)
        .attach('file', oggBuffer, { filename: 'voice-note.ogg', contentType: 'audio/ogg' });
      expect(sendRes.status).toBe(200);

      const mediaRes = await request(app.getHttpServer())
        .get(`/inbox/messages/${sendRes.body.message.id}/media`)
        .set('Cookie', company.cookie);

      expect(mediaRes.status).toBe(200);
      expect(mediaRes.header['content-type']).toBe('audio/ogg');
      expect(fakeMeta.mediaCalls).toHaveLength(1);
      expect(fakeMeta.mediaCalls[0]!.mediaId).toBe('uploaded-media-id');
    });

    it('non-media (TEXT) messages still 404 from the media endpoint after the AUDIO generalization', async () => {
      const company = await connectedCompanyWithInboundMessage();
      const prisma = getPrisma(app);
      const textMessage = await prisma.message.findFirstOrThrow({
        where: { organizationId: company.organizationId, companyId: company.companyId, type: 'TEXT' },
      });

      const res = await request(app.getHttpServer())
        .get(`/inbox/messages/${textMessage.id}/media`)
        .set('Cookie', company.cookie);

      expect(res.status).toBe(404);
    });

    it('existing IMAGE sending remains unaffected by the audio-send code path', async () => {
      const company = await connectedCompanyWithInboundMessage();

      const res = await request(app.getHttpServer())
        .post(`/inbox/conversations/${company.conversationId}/image`)
        .set('Cookie', company.cookie)
        .attach('file', Buffer.from('fake-jpeg-bytes'), { filename: 'photo.jpg', contentType: 'image/jpeg' });

      expect(res.status).toBe(200);
      expect(res.body.message.type).toBe('IMAGE');
      expect(res.body.message.status).toBe('SENT');
      expect(fakeMeta.sendAudioCalls).toHaveLength(0);
    });

    it('existing TEXT sending remains unaffected by the audio-send code path', async () => {
      const company = await connectedCompanyWithInboundMessage();

      const res = await request(app.getHttpServer())
        .post(`/inbox/conversations/${company.conversationId}/reply`)
        .set('Cookie', company.cookie)
        .send({ body: 'Still works exactly as before.' });

      expect(res.status).toBe(200);
      expect(res.body.message.type).toBe('TEXT');
      expect(res.body.message.status).toBe('SENT');
      expect(fakeMeta.uploadMediaCalls).toHaveLength(0);
      expect(fakeMeta.sendAudioCalls).toHaveLength(0);
    });
  });

  describe('POST /inbox/messages — "New message" free-form flow', () => {
    it('sends free-form text to an existing contact whose window is open, reusing their conversation', async () => {
      const company = await connectedCompanyWithInboundMessage();

      const res = await request(app.getHttpServer())
        .post('/inbox/messages')
        .set('Cookie', company.cookie)
        .send({ to: `+${company.waId}`, body: 'Starting a new thread with an existing contact.' });

      expect(res.status).toBe(200);
      expect(res.body.conversation.id).toBe(company.conversationId);
      expect(res.body.message.status).toBe('SENT');
      expect(res.body.message.direction).toBe('OUTBOUND');
      expect(fakeMeta.sendTextCalls).toHaveLength(1);
      expect(fakeMeta.sendTextCalls[0]!.to).toBe(company.waId);
    });

    it('blocks free-form text to a brand-new number that has never messaged this workspace', async () => {
      const prisma = getPrisma(app);
      const member = await seedOrgWithUser(prisma, 'COMPANY_ADMIN');
      const cookie = await loginAndGetCookie(app, member.email);
      await selectWorkspace(app, cookie, member.organizationId, member.companyId);
      const uniqueDigits = randomUUID().replace(/\D/g, '').padEnd(15, '4').slice(0, 15);
      ownedPhoneNumberIds.push(uniqueDigits);
      await request(app.getHttpServer())
        .post('/whatsapp/connection/manual')
        .set('Cookie', cookie)
        .send({
          phoneNumberId: uniqueDigits,
          wabaId: `waba${uniqueDigits}`.slice(0, 15),
          accessToken: 'EAAG' + 'x'.repeat(40),
          webhookVerifyToken: 'a-verify-token-value',
        });

      const brandNewNumber = `+1666${uniqueDigits}`.slice(0, 16);
      const res = await request(app.getHttpServer())
        .post('/inbox/messages')
        .set('Cookie', cookie)
        .send({ to: brandNewNumber, contactName: 'Brand New Lead', body: 'Hey there!' });

      expect(res.status).toBe(403);
      expect(fakeMeta.sendTextCalls).toHaveLength(0);

      // The contact row is still created (find-or-create), just never sent to.
      const contact = await prisma.contact.findFirst({
        where: { organizationId: member.organizationId, companyId: member.companyId },
      });
      expect(contact).toBeTruthy();
      expect(contact!.displayName).toBe('Brand New Lead');
    });

    it('VIEWER cannot start a new conversation', async () => {
      const company = await connectedCompanyWithInboundMessage();
      const viewer = await addCompanyMember(company.organizationId, company.companyId, 'VIEWER');

      const res = await request(app.getHttpServer())
        .post('/inbox/messages')
        .set('Cookie', viewer.cookie)
        .send({ to: `+${company.waId}`, body: 'Should be blocked.' });

      expect(res.status).toBe(403);
      expect(fakeMeta.sendTextCalls).toHaveLength(0);
    });

    it('a retried "new message" send with the same clientRequestId is not sent twice', async () => {
      const company = await connectedCompanyWithInboundMessage();
      const clientRequestId = randomUUID();
      const body = { to: `+${company.waId}`, body: 'Idempotent new-message text.', clientRequestId };

      const first = await request(app.getHttpServer()).post('/inbox/messages').set('Cookie', company.cookie).send(body);
      const second = await request(app.getHttpServer()).post('/inbox/messages').set('Cookie', company.cookie).send(body);

      expect(first.status).toBe(200);
      expect(second.status).toBe(200);
      expect(second.body.message.id).toBe(first.body.message.id);
      expect(fakeMeta.sendTextCalls).toHaveLength(1);
    });

    it('rejects a destination number that is not E.164', async () => {
      const company = await connectedCompanyWithInboundMessage();
      const res = await request(app.getHttpServer())
        .post('/inbox/messages')
        .set('Cookie', company.cookie)
        .send({ to: '0300-1234567', body: 'Bad number format.' });
      expect(res.status).toBe(400);
    });

    it('two different workspaces starting a conversation with the same phone number get independent contacts', async () => {
      const prisma = getPrisma(app);
      const sharedDigits = randomUUID().replace(/\D/g, '').padEnd(15, '8').slice(0, 15);
      const sharedNumber = `+1${sharedDigits}`.slice(0, 16);

      async function connectedAdmin() {
        const member = await seedOrgWithUser(prisma, 'COMPANY_ADMIN');
        const cookie = await loginAndGetCookie(app, member.email);
        await selectWorkspace(app, cookie, member.organizationId, member.companyId);
        const phoneNumberId = randomUUID().replace(/\D/g, '').padEnd(15, '3').slice(0, 15);
        ownedPhoneNumberIds.push(phoneNumberId);
        await request(app.getHttpServer())
          .post('/whatsapp/connection/manual')
          .set('Cookie', cookie)
          .send({
            phoneNumberId,
            wabaId: `waba${phoneNumberId}`.slice(0, 15),
            accessToken: 'EAAG' + 'x'.repeat(40),
            webhookVerifyToken: 'a-verify-token-value',
          });
        return { ...member, cookie };
      }

      const companyA = await connectedAdmin();
      const companyB = await connectedAdmin();

      // Neither has an open window yet, so both attempts are correctly
      // blocked — but each must independently create its own Contact row
      // scoped to its own workspace, never sharing or leaking one.
      await request(app.getHttpServer())
        .post('/inbox/messages')
        .set('Cookie', companyA.cookie)
        .send({ to: sharedNumber, body: 'From company A.' });
      await request(app.getHttpServer())
        .post('/inbox/messages')
        .set('Cookie', companyB.cookie)
        .send({ to: sharedNumber, body: 'From company B.' });

      const contactsA = await prisma.contact.findMany({
        where: { organizationId: companyA.organizationId, companyId: companyA.companyId },
      });
      const contactsB = await prisma.contact.findMany({
        where: { organizationId: companyB.organizationId, companyId: companyB.companyId },
      });
      expect(contactsA).toHaveLength(1);
      expect(contactsB).toHaveLength(1);
      expect(contactsA[0]!.id).not.toBe(contactsB[0]!.id);
    });
  });

  describe('Archive, restore, and permanent delete', () => {
    it('archiving hides a conversation from the active Inbox but keeps its messages intact', async () => {
      const company = await connectedCompanyWithInboundMessage();

      const archiveRes = await request(app.getHttpServer())
        .post(`/inbox/conversations/${company.conversationId}/archive`)
        .set('Cookie', company.cookie);
      expect(archiveRes.status).toBe(200);
      expect(archiveRes.body.conversation.archivedAt).toBeTruthy();

      const activeRes = await request(app.getHttpServer()).get('/inbox/conversations').set('Cookie', company.cookie);
      expect(activeRes.body.conversations.map((c: { id: string }) => c.id)).not.toContain(company.conversationId);

      const archivedRes = await request(app.getHttpServer())
        .get('/inbox/conversations?archived=true')
        .set('Cookie', company.cookie);
      expect(archivedRes.body.conversations.map((c: { id: string }) => c.id)).toContain(company.conversationId);

      const messagesRes = await request(app.getHttpServer())
        .get(`/inbox/conversations/${company.conversationId}/messages`)
        .set('Cookie', company.cookie);
      expect(messagesRes.status).toBe(200);
      expect(messagesRes.body.messages).toHaveLength(1);
    });

    it('restoring brings an archived conversation back to the active Inbox', async () => {
      const company = await connectedCompanyWithInboundMessage();
      await request(app.getHttpServer())
        .post(`/inbox/conversations/${company.conversationId}/archive`)
        .set('Cookie', company.cookie);

      const restoreRes = await request(app.getHttpServer())
        .post(`/inbox/conversations/${company.conversationId}/restore`)
        .set('Cookie', company.cookie);
      expect(restoreRes.status).toBe(200);
      expect(restoreRes.body.conversation.archivedAt).toBeNull();

      const activeRes = await request(app.getHttpServer()).get('/inbox/conversations').set('Cookie', company.cookie);
      expect(activeRes.body.conversations.map((c: { id: string }) => c.id)).toContain(company.conversationId);

      const archivedRes = await request(app.getHttpServer())
        .get('/inbox/conversations?archived=true')
        .set('Cookie', company.cookie);
      expect(archivedRes.body.conversations.map((c: { id: string }) => c.id)).not.toContain(company.conversationId);
    });

    it('a new inbound message automatically un-archives the conversation', async () => {
      const company = await connectedCompanyWithInboundMessage();
      await request(app.getHttpServer())
        .post(`/inbox/conversations/${company.conversationId}/archive`)
        .set('Cookie', company.cookie);

      await postWebhook(app, inboundMessagePayload(company.phoneNumberId, company.waId, 'Following up again.'));

      const prisma = getPrisma(app);
      const conversation = await prisma.conversation.findUnique({ where: { id: company.conversationId } });
      expect(conversation!.archivedAt).toBeNull();
    });

    it('a reply automatically un-archives the conversation it is sent in', async () => {
      const company = await connectedCompanyWithInboundMessage();
      await request(app.getHttpServer())
        .post(`/inbox/conversations/${company.conversationId}/archive`)
        .set('Cookie', company.cookie);

      const res = await request(app.getHttpServer())
        .post(`/inbox/conversations/${company.conversationId}/reply`)
        .set('Cookie', company.cookie)
        .send({ body: 'Replying to an archived thread.' });
      expect(res.status).toBe(200);

      const prisma = getPrisma(app);
      const conversation = await prisma.conversation.findUnique({ where: { id: company.conversationId } });
      expect(conversation!.archivedAt).toBeNull();
    });

    it('VIEWER cannot archive a conversation', async () => {
      const company = await connectedCompanyWithInboundMessage();
      const viewer = await addCompanyMember(company.organizationId, company.companyId, 'VIEWER');

      const res = await request(app.getHttpServer())
        .post(`/inbox/conversations/${company.conversationId}/archive`)
        .set('Cookie', viewer.cookie);
      expect(res.status).toBe(403);
    });

    it('AGENT can archive and restore, but cannot delete a conversation permanently', async () => {
      const company = await connectedCompanyWithInboundMessage();
      const agent = await addCompanyMember(company.organizationId, company.companyId, 'AGENT');

      const archiveRes = await request(app.getHttpServer())
        .post(`/inbox/conversations/${company.conversationId}/archive`)
        .set('Cookie', agent.cookie);
      expect(archiveRes.status).toBe(200);

      const restoreRes = await request(app.getHttpServer())
        .post(`/inbox/conversations/${company.conversationId}/restore`)
        .set('Cookie', agent.cookie);
      expect(restoreRes.status).toBe(200);

      const deleteRes = await request(app.getHttpServer())
        .delete(`/inbox/conversations/${company.conversationId}`)
        .set('Cookie', agent.cookie);
      expect(deleteRes.status).toBe(403);

      const prisma = getPrisma(app);
      const conversation = await prisma.conversation.findUnique({ where: { id: company.conversationId } });
      expect(conversation).toBeTruthy();
    });

    it('COMPANY_ADMIN can permanently delete a conversation — its messages are gone, but the contact is untouched', async () => {
      const company = await connectedCompanyWithInboundMessage();
      const prisma = getPrisma(app);
      const contactBefore = await prisma.contact.findFirst({
        where: { organizationId: company.organizationId, companyId: company.companyId, waId: company.waId },
      });
      expect(contactBefore).toBeTruthy();

      const res = await request(app.getHttpServer())
        .delete(`/inbox/conversations/${company.conversationId}`)
        .set('Cookie', company.cookie);
      expect(res.status).toBe(200);
      expect(res.body.deleted).toBe(true);

      const conversation = await prisma.conversation.findUnique({ where: { id: company.conversationId } });
      expect(conversation).toBeNull();

      const messages = await prisma.message.findMany({ where: { conversationId: company.conversationId } });
      expect(messages).toHaveLength(0);

      const contactAfter = await prisma.contact.findUnique({ where: { id: contactBefore!.id } });
      expect(contactAfter).toBeTruthy();
    });

    it('deleting a conversation records an audit event; archiving and restoring do too', async () => {
      const company = await connectedCompanyWithInboundMessage();
      const prisma = getPrisma(app);

      await request(app.getHttpServer())
        .post(`/inbox/conversations/${company.conversationId}/archive`)
        .set('Cookie', company.cookie);
      await request(app.getHttpServer())
        .post(`/inbox/conversations/${company.conversationId}/restore`)
        .set('Cookie', company.cookie);
      await request(app.getHttpServer())
        .delete(`/inbox/conversations/${company.conversationId}`)
        .set('Cookie', company.cookie);

      const events = await prisma.auditEvent.findMany({
        where: {
          organizationId: company.organizationId,
          companyId: company.companyId,
          entityId: company.conversationId,
        },
        orderBy: { occurredAt: 'asc' },
      });
      const actions = events.map((e) => e.action);
      expect(actions).toContain('conversations.archived');
      expect(actions).toContain('conversations.restored');
      expect(actions).toContain('conversations.deleted_permanently');
    });

    it('a workspace cannot archive, restore, or delete another workspace\'s conversation (tenant isolation)', async () => {
      const companyA = await connectedCompanyWithInboundMessage();
      const companyB = await connectedCompanyWithInboundMessage();

      const archiveRes = await request(app.getHttpServer())
        .post(`/inbox/conversations/${companyA.conversationId}/archive`)
        .set('Cookie', companyB.cookie);
      expect(archiveRes.status).toBe(404);

      const restoreRes = await request(app.getHttpServer())
        .post(`/inbox/conversations/${companyA.conversationId}/restore`)
        .set('Cookie', companyB.cookie);
      expect(restoreRes.status).toBe(404);

      const deleteRes = await request(app.getHttpServer())
        .delete(`/inbox/conversations/${companyA.conversationId}`)
        .set('Cookie', companyB.cookie);
      expect(deleteRes.status).toBe(404);

      const prisma = getPrisma(app);
      const conversation = await prisma.conversation.findUnique({ where: { id: companyA.conversationId } });
      expect(conversation).toBeTruthy();
    });
  });

  it('never returns or logs the access token in inbox responses', async () => {
    const company = await connectedCompanyWithInboundMessage();
    const listRes = await request(app.getHttpServer()).get('/inbox/conversations').set('Cookie', company.cookie);
    const messagesRes = await request(app.getHttpServer())
      .get(`/inbox/conversations/${company.conversationId}/messages`)
      .set('Cookie', company.cookie);
    const replyRes = await request(app.getHttpServer())
      .post(`/inbox/conversations/${company.conversationId}/reply`)
      .set('Cookie', company.cookie)
      .send({ body: 'Checking token leakage.' });

    for (const res of [listRes, messagesRes, replyRes]) {
      expect(JSON.stringify(res.body)).not.toContain('EAAG');
    }
  });
});
