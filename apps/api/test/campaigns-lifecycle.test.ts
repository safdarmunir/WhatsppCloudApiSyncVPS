import { randomUUID, createHmac } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { INestApplication } from '@nestjs/common';
import type {
  CreatedTemplateResult,
  ExchangedToken,
  MediaFile,
  MetaGraphClient,
  PhoneNumberDetails,
  RemoteTemplate,
  SendMessageResult,
  TemplateMessagePayload,
  UploadedMedia,
} from '../src/whatsapp/meta-graph-client';
import { CampaignDispatchService } from '../src/campaigns/campaign-dispatch.service';
import { RateLimitGuard } from '../src/common/rate-limit.guard';
import { createTestApp, getPrisma, loginAndGetCookie, seedOrgWithUser, selectWorkspace, type SeededMember } from './helpers';
import { closeWebhookQueue, deliverQueuedJobForBody } from './webhook-queue-harness';

class FakeMetaGraphClient implements MetaGraphClient {
  public templates: RemoteTemplate[] = [];
  public async getPhoneNumberDetails(): Promise<PhoneNumberDetails> {
    return { id: 'unused' };
  }
  public async getMedia(): Promise<MediaFile> {
    throw new Error('getMedia is not used by this test.');
  }
  public async uploadMedia(): Promise<UploadedMedia> {
    throw new Error('uploadMedia is not used by this test.');
  }
  public async sendImageMessage(): Promise<SendMessageResult> {
    throw new Error('sendImageMessage is not used by this test.');
  }
  public async sendAudioMessage(): Promise<SendMessageResult> {
    throw new Error('sendAudioMessage is not used by this test.');
  }
  public async exchangeCodeForToken(): Promise<ExchangedToken> {
    return { accessToken: 'unused' };
  }
  public async listTemplates(): Promise<RemoteTemplate[]> {
    return this.templates;
  }
  public async sendTemplateMessage(): Promise<SendMessageResult> {
    return { metaMessageId: `wamid.${randomUUID()}` };
  }
  public async sendTextMessage(): Promise<SendMessageResult> {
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
}

function uniquePkPhone(): string {
  const digits = randomUUID().replace(/\D/g, '').padEnd(9, '4').slice(0, 9);
  return `923${digits}`;
}

/** Phone numbers the fixtures below legitimately own — see the fake's
 * listPhoneNumbers. */
const ownedPhoneNumberIds: string[] = [];

function manualConnectionPayload() {
  const uniqueDigits = randomUUID().replace(/\D/g, '').padEnd(15, '5').slice(0, 15);
  ownedPhoneNumberIds.push(uniqueDigits);
  return {
    phoneNumberId: uniqueDigits,
    wabaId: `waba${uniqueDigits}`.slice(0, 15),
    accessToken: 'EAAG' + 'x'.repeat(40),
    webhookVerifyToken: 'a-verify-token-value',
  };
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

function statusWebhookPayload(phoneNumberId: string, metaMessageId: string, status: string) {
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

describe('Campaigns: lifecycle (schedule, recipient status updates)', () => {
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
    fakeMeta.templates = [];
  });

  async function authenticatedMember(role: Parameters<typeof seedOrgWithUser>[1]): Promise<SeededMember & { cookie: string }> {
    const prisma = getPrisma(app);
    const member = await seedOrgWithUser(prisma, role);
    const cookie = await loginAndGetCookie(app, member.email);
    const selectRes = await selectWorkspace(app, cookie, member.organizationId, member.companyId);
    if (selectRes.status !== 200) {
      throw new Error(`Failed to select workspace: ${selectRes.status} ${JSON.stringify(selectRes.body)}`);
    }
    return { ...member, cookie };
  }

  async function connectedAdmin() {
    const admin = await authenticatedMember('COMPANY_ADMIN');
    const payload = manualConnectionPayload();
    const res = await request(app.getHttpServer()).post('/whatsapp/connection/manual').set('Cookie', admin.cookie).send(payload);
    if (res.status !== 200 && res.status !== 201) {
      throw new Error(`Failed to connect: ${res.status} ${JSON.stringify(res.body)}`);
    }
    return { admin, payload };
  }

  async function groupWithContacts(cookie: string, count = 1) {
    const groupName = `Lifecycle Group ${randomUUID()}`;
    const rows = Array.from({ length: count }).map((_, i) => ({ name: `Contact ${i}`, phone: uniquePkPhone() }));
    const res = await request(app.getHttpServer())
      .post('/contacts/import')
      .set('Cookie', cookie)
      .send({ rows, group: { mode: 'new', name: groupName }, dryRun: false });
    return { groupId: res.body.result.groupId as string };
  }

  it('scheduling a campaign for a future date sets status SCHEDULED and stores scheduledAt', async () => {
    const { admin } = await connectedAdmin();
    fakeMeta.templates = [{ id: 't1', name: 'scheduled_template', language: 'en_US', status: 'APPROVED', components: [] }];
    await request(app.getHttpServer()).post('/templates/sync').set('Cookie', admin.cookie);
    const template = (await request(app.getHttpServer()).get('/templates').set('Cookie', admin.cookie)).body.templates[0];
    const { groupId } = await groupWithContacts(admin.cookie);

    const draft = await request(app.getHttpServer()).post('/campaigns/whatsapp').set('Cookie', admin.cookie).send({ name: 'Scheduled', groupId });
    const campaignId = draft.body.campaign.id;
    const scheduledAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    await request(app.getHttpServer())
      .patch(`/campaigns/${campaignId}`)
      .set('Cookie', admin.cookie)
      .send({ templateId: template.id, scheduledAt });

    const sendRes = await request(app.getHttpServer()).post(`/campaigns/${campaignId}/send`).set('Cookie', admin.cookie);
    expect(sendRes.status).toBe(200);
    expect(sendRes.body.campaign.status).toBe('SCHEDULED');
    expect(new Date(sendRes.body.campaign.scheduledAt).toISOString()).toBe(scheduledAt);

    // A SCHEDULED campaign is a valid tick-processable state (the very first
    // tick a delayed BullMQ job fires once scheduledAt arrives) — proves the
    // status transitions through to RUNNING/COMPLETED just like QUEUED does.
    await app.get(CampaignDispatchService).processTick(campaignId);
    const getRes = await request(app.getHttpServer()).get(`/campaigns/${campaignId}`).set('Cookie', admin.cookie);
    expect(getRes.body.campaign.status).toBe('COMPLETED');
    expect(getRes.body.campaign.startedAt).toBeTruthy();
  });

  it('a Meta delivery-status webhook mirrors onto the matching CampaignRecipient, forward-only', async () => {
    const { admin, payload } = await connectedAdmin();
    fakeMeta.templates = [{ id: 't1', name: 'status_template', language: 'en_US', status: 'APPROVED', components: [] }];
    await request(app.getHttpServer()).post('/templates/sync').set('Cookie', admin.cookie);
    const template = (await request(app.getHttpServer()).get('/templates').set('Cookie', admin.cookie)).body.templates[0];
    const { groupId } = await groupWithContacts(admin.cookie, 1);

    const draft = await request(app.getHttpServer()).post('/campaigns/whatsapp').set('Cookie', admin.cookie).send({ name: 'Webhook Status', groupId });
    const campaignId = draft.body.campaign.id;
    await request(app.getHttpServer()).patch(`/campaigns/${campaignId}`).set('Cookie', admin.cookie).send({ templateId: template.id });
    await request(app.getHttpServer()).post(`/campaigns/${campaignId}/send`).set('Cookie', admin.cookie);
    await app.get(CampaignDispatchService).processTick(campaignId);

    const prisma = getPrisma(app);
    const recipient = await prisma.campaignRecipient.findFirstOrThrow({ where: { campaignId } });
    expect(recipient.status).toBe('SENT');
    expect(recipient.metaMessageId).toBeTruthy();

    const deliveredRes = await postWebhook(app, statusWebhookPayload(payload.phoneNumberId, recipient.metaMessageId!, 'delivered'));
    expect(deliveredRes.status).toBe(200);
    const afterDelivered = await prisma.campaignRecipient.findUniqueOrThrow({ where: { id: recipient.id } });
    expect(afterDelivered.status).toBe('DELIVERED');
    expect(afterDelivered.deliveredAt).toBeTruthy();

    const readRes = await postWebhook(app, statusWebhookPayload(payload.phoneNumberId, recipient.metaMessageId!, 'read'));
    expect(readRes.status).toBe(200);
    const afterRead = await prisma.campaignRecipient.findUniqueOrThrow({ where: { id: recipient.id } });
    expect(afterRead.status).toBe('READ');

    // Forward-only: an out-of-order "delivered" replay after "read" must never regress the status.
    await postWebhook(app, statusWebhookPayload(payload.phoneNumberId, recipient.metaMessageId!, 'delivered'));
    const afterReplay = await prisma.campaignRecipient.findUniqueOrThrow({ where: { id: recipient.id } });
    expect(afterReplay.status).toBe('READ');
  });
});
