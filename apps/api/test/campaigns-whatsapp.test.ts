import { randomUUID } from 'node:crypto';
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
import { MetaApiError } from '../src/whatsapp/meta-graph-client';
import { createTestApp, getPrisma, loginAndGetCookie, seedOrgWithUser, selectWorkspace, type SeededMember } from './helpers';

class FakeMetaGraphClient implements MetaGraphClient {
  public templates: RemoteTemplate[] = [];
  public sendCalls: Array<{ phoneNumberId: string; accessToken: string; payload: TemplateMessagePayload }> = [];
  public sendShouldFail = false;
  /**
   * Status code the fake fails with. Phase 2 classifies Meta failures:
   * 4xx (except 408/429) is permanent and fails the recipient immediately,
   * everything else is transient and releases it for a bounded retry.
   * Defaults to a permanent 400 so `sendShouldFail` keeps meaning
   * "this send is rejected outright", as it did before.
   */
  public sendFailureStatus = 400;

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
  public async sendTemplateMessage(
    phoneNumberId: string,
    accessToken: string,
    payload: TemplateMessagePayload,
  ): Promise<SendMessageResult> {
    this.sendCalls.push({ phoneNumberId, accessToken, payload });
    if (this.sendShouldFail) throw new MetaApiError('Meta rejected this template message.', this.sendFailureStatus);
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

describe('Campaigns: WhatsApp', () => {
  let app: INestApplication;
  let fakeMeta: FakeMetaGraphClient;

  beforeAll(async () => {
    fakeMeta = new FakeMetaGraphClient();
    app = await createTestApp({ metaClient: fakeMeta });
  });

  afterAll(async () => {
    await app.close();
  });

  afterEach(() => {
    RateLimitGuard.resetForTests();
    fakeMeta.templates = [];
    fakeMeta.sendShouldFail = false;
    fakeMeta.sendFailureStatus = 400;
    fakeMeta.sendCalls = [];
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

  async function groupWithContacts(cookie: string, count = 2) {
    const groupName = `WA Group ${randomUUID()}`;
    const rows = Array.from({ length: count }).map((_, i) => ({ name: `Contact ${i}`, phone: uniquePkPhone() }));
    const res = await request(app.getHttpServer())
      .post('/contacts/import')
      .set('Cookie', cookie)
      .send({ rows, group: { mode: 'new', name: groupName }, dryRun: false });
    if (res.status !== 200) {
      throw new Error(`Failed to seed group: ${res.status} ${JSON.stringify(res.body)}`);
    }
    return { groupId: res.body.result.groupId as string, groupName };
  }

  async function syncApprovedTemplate(cookie: string) {
    fakeMeta.templates = [
      {
        id: 't1',
        name: 'campaign_template',
        language: 'en_US',
        status: 'APPROVED',
        components: [{ type: 'BODY', text: 'Hi {{1}}, thanks for being a customer!' }],
      },
    ];
    const res = await request(app.getHttpServer()).post('/templates/sync').set('Cookie', cookie);
    if (res.status !== 200) throw new Error('Failed to sync template');
    return res.body.templates[0];
  }

  it('creates a WhatsApp campaign draft with no WhatsApp connection configured', async () => {
    const admin = await authenticatedMember('COMPANY_ADMIN');
    const { groupId, groupName } = await groupWithContacts(admin.cookie);

    const res = await request(app.getHttpServer())
      .post('/campaigns/whatsapp')
      .set('Cookie', admin.cookie)
      .send({ name: 'Draft Without Connection', groupId });

    expect(res.status).toBe(201);
    expect(res.body.campaign.status).toBe('DRAFT');
    expect(res.body.campaign.channel).toBe('WHATSAPP');
    expect(res.body.campaign.groupName).toBe(groupName);
  });

  it('rejects sending a campaign that is not ready (no template/connection) and creates no recipients', async () => {
    const admin = await authenticatedMember('COMPANY_ADMIN');
    const { groupId } = await groupWithContacts(admin.cookie);
    const draft = await request(app.getHttpServer())
      .post('/campaigns/whatsapp')
      .set('Cookie', admin.cookie)
      .send({ name: 'Not Ready', groupId });

    const sendRes = await request(app.getHttpServer())
      .post(`/campaigns/${draft.body.campaign.id}/send`)
      .set('Cookie', admin.cookie);
    expect(sendRes.status).toBe(409);

    const testRes = await request(app.getHttpServer())
      .post(`/campaigns/${draft.body.campaign.id}/test`)
      .set('Cookie', admin.cookie);
    expect(testRes.status).toBe(409);

    const prisma = getPrisma(app);
    const recipients = await prisma.campaignRecipient.count({ where: { campaignId: draft.body.campaign.id } });
    expect(recipients).toBe(0);
  });

  it('rejects selecting a template that is not APPROVED', async () => {
    const { admin } = await connectedAdmin();
    fakeMeta.templates = [{ id: 't1', name: 'pending_template', language: 'en_US', status: 'PENDING', components: [] }];
    await request(app.getHttpServer()).post('/templates/sync').set('Cookie', admin.cookie);
    const template = (await request(app.getHttpServer()).get('/templates').set('Cookie', admin.cookie)).body.templates[0];

    const { groupId } = await groupWithContacts(admin.cookie);
    const draft = await request(app.getHttpServer()).post('/campaigns/whatsapp').set('Cookie', admin.cookie).send({ name: 'Pending Template', groupId });

    const patchRes = await request(app.getHttpServer())
      .patch(`/campaigns/${draft.body.campaign.id}`)
      .set('Cookie', admin.cookie)
      .send({ templateId: template.id });
    expect(patchRes.status).toBe(409);
  });

  it('computes audience preview eligible/excluded counts matching group eligibility', async () => {
    const { admin } = await connectedAdmin();
    const { groupId } = await groupWithContacts(admin.cookie, 3);
    const draft = await request(app.getHttpServer()).post('/campaigns/whatsapp').set('Cookie', admin.cookie).send({ name: 'Audience Test', groupId });

    const previewRes = await request(app.getHttpServer())
      .post(`/campaigns/${draft.body.campaign.id}/audience-preview`)
      .set('Cookie', admin.cookie);
    expect(previewRes.status).toBe(200);
    expect(previewRes.body.preview.totalContacts).toBe(3);
    expect(previewRes.body.preview.eligibleRecipients).toBe(3);
    expect(previewRes.body.preview.excludedRecipients).toBe(0);

    const eligibilityRes = await request(app.getHttpServer()).get(`/groups/${groupId}/campaign-eligibility`).set('Cookie', admin.cookie);
    expect(previewRes.body.preview.eligibleRecipients).toBe(eligibilityRes.body.eligibility.whatsapp.eligible);
  });

  it('resolves variable mapping (contact field + static) per recipient when sending', async () => {
    const { admin } = await connectedAdmin();
    const template = await syncApprovedTemplate(admin.cookie);
    const { groupId } = await groupWithContacts(admin.cookie, 1);
    const draft = await request(app.getHttpServer()).post('/campaigns/whatsapp').set('Cookie', admin.cookie).send({ name: 'Variable Mapping', groupId });
    const campaignId = draft.body.campaign.id;

    await request(app.getHttpServer())
      .patch(`/campaigns/${campaignId}`)
      .set('Cookie', admin.cookie)
      .send({ templateId: template.id, variableMapping: { body: [{ type: 'contact_field', field: 'name' }] } });

    await request(app.getHttpServer()).post(`/campaigns/${campaignId}/audience-preview`).set('Cookie', admin.cookie);
    const sendRes = await request(app.getHttpServer()).post(`/campaigns/${campaignId}/send`).set('Cookie', admin.cookie);
    expect(sendRes.status).toBe(200);

    const dispatchService = app.get(CampaignDispatchService);
    await dispatchService.processTick(campaignId);

    expect(fakeMeta.sendCalls).toHaveLength(1);
    const bodyComponent = (fakeMeta.sendCalls[0]!.payload.components as Array<{ type: string; parameters: Array<{ text: string }> }>).find(
      (c) => c.type === 'body',
    );
    expect(bodyComponent?.parameters[0]?.text).toBe('Contact 0');

    const prisma = getPrisma(app);
    const recipient = await prisma.campaignRecipient.findFirst({ where: { campaignId } });
    expect(recipient?.status).toBe('SENT');
    expect(recipient?.metaMessageId).toBeTruthy();
  });

  it('sends a test message synchronously without creating recipient rows, and fails without a connection', async () => {
    const { admin } = await connectedAdmin();
    const template = await syncApprovedTemplate(admin.cookie);
    const { groupId } = await groupWithContacts(admin.cookie, 1);
    const draft = await request(app.getHttpServer()).post('/campaigns/whatsapp').set('Cookie', admin.cookie).send({ name: 'Test Send', groupId });
    const campaignId = draft.body.campaign.id;

    await request(app.getHttpServer())
      .patch(`/campaigns/${campaignId}`)
      .set('Cookie', admin.cookie)
      .send({ templateId: template.id, testPhoneNumber: '+923001234567' });

    const testRes = await request(app.getHttpServer()).post(`/campaigns/${campaignId}/test`).set('Cookie', admin.cookie);
    expect(testRes.status).toBe(200);
    expect(fakeMeta.sendCalls).toHaveLength(1);

    const prisma = getPrisma(app);
    const recipients = await prisma.campaignRecipient.count({ where: { campaignId } });
    expect(recipients).toBe(0);
  });

  it('end to end: send now moves the campaign through QUEUED -> RUNNING -> COMPLETED as ticks process', async () => {
    const { admin } = await connectedAdmin();
    const template = await syncApprovedTemplate(admin.cookie);
    const { groupId } = await groupWithContacts(admin.cookie, 2);
    const draft = await request(app.getHttpServer()).post('/campaigns/whatsapp').set('Cookie', admin.cookie).send({ name: 'Full Send', groupId });
    const campaignId = draft.body.campaign.id;
    await request(app.getHttpServer()).patch(`/campaigns/${campaignId}`).set('Cookie', admin.cookie).send({ templateId: template.id });

    const sendRes = await request(app.getHttpServer()).post(`/campaigns/${campaignId}/send`).set('Cookie', admin.cookie);
    expect(sendRes.status).toBe(200);
    expect(['QUEUED', 'RUNNING']).toContain(sendRes.body.campaign.status);
    expect(sendRes.body.campaign.eligibleRecipients).toBe(2);

    const dispatchService = app.get(CampaignDispatchService);
    await dispatchService.processTick(campaignId);

    const getRes = await request(app.getHttpServer()).get(`/campaigns/${campaignId}`).set('Cookie', admin.cookie);
    expect(getRes.body.campaign.status).toBe('COMPLETED');
    expect(fakeMeta.sendCalls).toHaveLength(2);

    const prisma = getPrisma(app);
    const sentCount = await prisma.campaignRecipient.count({ where: { campaignId, status: 'SENT' } });
    expect(sentCount).toBe(2);

    // Every message the dispatcher created carries the campaign origin.
    const campaignMessages = await prisma.message.findMany({
      where: { organizationId: admin.organizationId, companyId: admin.companyId, direction: 'OUTBOUND' },
    });
    expect(campaignMessages).toHaveLength(2);
    expect(campaignMessages.map((m) => m.source)).toEqual(['CAMPAIGN', 'CAMPAIGN']);
  });

  it('a transient Meta failure releases the recipient for a bounded retry instead of failing it outright', async () => {
    const { admin } = await connectedAdmin();
    const template = await syncApprovedTemplate(admin.cookie);
    const { groupId } = await groupWithContacts(admin.cookie, 1);
    const draft = await request(app.getHttpServer()).post('/campaigns/whatsapp').set('Cookie', admin.cookie).send({ name: 'Transient Failure', groupId });
    const campaignId = draft.body.campaign.id;
    await request(app.getHttpServer()).patch(`/campaigns/${campaignId}`).set('Cookie', admin.cookie).send({ templateId: template.id });
    await request(app.getHttpServer()).post(`/campaigns/${campaignId}/send`).set('Cookie', admin.cookie);

    // 503: Meta was unreachable. Retrying may well succeed, so permanently
    // failing the recipient here would lose a message for no reason — the
    // behaviour audit finding C-05 flagged.
    fakeMeta.sendShouldFail = true;
    fakeMeta.sendFailureStatus = 503;
    await app.get(CampaignDispatchService).processTick(campaignId);

    const prisma = getPrisma(app);
    const recipient = await prisma.campaignRecipient.findFirst({ where: { campaignId } });
    expect(recipient?.status).toBe('QUEUED');
    expect(recipient?.attemptCount).toBe(1);
    expect(recipient?.failureReason).toBeTruthy();
    // The claim was released, so the next tick can pick it straight up.
    expect(recipient?.claimToken).toBeNull();
  });

  it('a permanent Meta send failure marks the recipient FAILED with a reason, without failing the whole batch', async () => {
    const { admin } = await connectedAdmin();
    const template = await syncApprovedTemplate(admin.cookie);
    const { groupId } = await groupWithContacts(admin.cookie, 1);
    const draft = await request(app.getHttpServer()).post('/campaigns/whatsapp').set('Cookie', admin.cookie).send({ name: 'Failure Test', groupId });
    const campaignId = draft.body.campaign.id;
    await request(app.getHttpServer()).patch(`/campaigns/${campaignId}`).set('Cookie', admin.cookie).send({ templateId: template.id });
    await request(app.getHttpServer()).post(`/campaigns/${campaignId}/send`).set('Cookie', admin.cookie);

    fakeMeta.sendShouldFail = true;
    await app.get(CampaignDispatchService).processTick(campaignId);

    const prisma = getPrisma(app);
    const recipient = await prisma.campaignRecipient.findFirst({ where: { campaignId } });
    expect(recipient?.status).toBe('FAILED');
    expect(recipient?.failureReason).toBeTruthy();
  });

  it('pause halts further sending, and resume continues it', async () => {
    const { admin } = await connectedAdmin();
    const template = await syncApprovedTemplate(admin.cookie);
    const { groupId } = await groupWithContacts(admin.cookie, 2);
    const draft = await request(app.getHttpServer()).post('/campaigns/whatsapp').set('Cookie', admin.cookie).send({ name: 'Pause Resume', groupId });
    const campaignId = draft.body.campaign.id;
    await request(app.getHttpServer())
      .patch(`/campaigns/${campaignId}`)
      .set('Cookie', admin.cookie)
      .send({ templateId: template.id, sendRatePerMinute: 12 }); // 12/min * 5s/60s = 1 per tick
    await request(app.getHttpServer()).post(`/campaigns/${campaignId}/send`).set('Cookie', admin.cookie);

    const dispatchService = app.get(CampaignDispatchService);
    await dispatchService.processTick(campaignId); // sends 1 of 2, campaign now RUNNING

    const pauseRes = await request(app.getHttpServer()).post(`/campaigns/${campaignId}/pause`).set('Cookie', admin.cookie);
    expect(pauseRes.status).toBe(200);
    expect(pauseRes.body.campaign.status).toBe('PAUSED');

    // A tick firing while paused must be a strict no-op.
    await dispatchService.processTick(campaignId);
    expect(fakeMeta.sendCalls).toHaveLength(1);

    const resumeRes = await request(app.getHttpServer()).post(`/campaigns/${campaignId}/resume`).set('Cookie', admin.cookie);
    expect(resumeRes.status).toBe(200);
    expect(resumeRes.body.campaign.status).toBe('QUEUED');

    await dispatchService.processTick(campaignId);
    expect(fakeMeta.sendCalls).toHaveLength(2);

    const finalRes = await request(app.getHttpServer()).get(`/campaigns/${campaignId}`).set('Cookie', admin.cookie);
    expect(finalRes.body.campaign.status).toBe('COMPLETED');
  });

  it('cancel stops the campaign permanently — a later tick is a no-op', async () => {
    const { admin } = await connectedAdmin();
    const template = await syncApprovedTemplate(admin.cookie);
    const { groupId } = await groupWithContacts(admin.cookie, 1);
    const draft = await request(app.getHttpServer()).post('/campaigns/whatsapp').set('Cookie', admin.cookie).send({ name: 'Cancel Test', groupId });
    const campaignId = draft.body.campaign.id;
    await request(app.getHttpServer()).patch(`/campaigns/${campaignId}`).set('Cookie', admin.cookie).send({ templateId: template.id });
    await request(app.getHttpServer()).post(`/campaigns/${campaignId}/send`).set('Cookie', admin.cookie);

    const cancelRes = await request(app.getHttpServer()).post(`/campaigns/${campaignId}/cancel`).set('Cookie', admin.cookie);
    expect(cancelRes.status).toBe(200);
    expect(cancelRes.body.campaign.status).toBe('CANCELLED');

    await app.get(CampaignDispatchService).processTick(campaignId);
    expect(fakeMeta.sendCalls).toHaveLength(0);

    const prisma = getPrisma(app);
    const recipient = await prisma.campaignRecipient.findFirst({ where: { campaignId } });
    expect(recipient?.status).toBe('QUEUED');
  });

  it('a workspace never sees another workspace\'s campaigns (tenant isolation)', async () => {
    const { admin: adminA } = await connectedAdmin();
    const { groupId: groupIdA } = await groupWithContacts(adminA.cookie);
    await request(app.getHttpServer()).post('/campaigns/whatsapp').set('Cookie', adminA.cookie).send({ name: 'Only In A', groupId: groupIdA });

    const { admin: adminB } = await connectedAdmin();
    const listRes = await request(app.getHttpServer()).get('/campaigns').set('Cookie', adminB.cookie);
    expect(listRes.body.campaigns).toEqual([]);
  });
});
