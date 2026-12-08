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
import { RateLimitGuard } from '../src/common/rate-limit.guard';
import { createTestApp, getPrisma, loginAndGetCookie, seedOrgWithUser, selectWorkspace, type SeededMember } from './helpers';

class FakeMetaGraphClient implements MetaGraphClient {
  public templates: RemoteTemplate[] = [];
  public sendCalls: Array<{ phoneNumberId: string; accessToken: string; payload: TemplateMessagePayload }> = [];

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

describe('Campaigns: draft editing (reopen, update, unschedule)', () => {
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
    const groupName = `Edit Group ${randomUUID()}`;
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

  async function syncApprovedTemplate(cookie: string, name = 'edit_template') {
    fakeMeta.templates = [
      { id: `meta-${name}`, name, language: 'en_US', status: 'APPROVED', components: [{ type: 'BODY', text: 'Hi {{1}}!' }] },
    ];
    const res = await request(app.getHttpServer()).post('/templates/sync').set('Cookie', cookie);
    if (res.status !== 200) throw new Error('Failed to sync template');
    return res.body.templates.find((t: { name: string }) => t.name === name);
  }

  async function whatsappDraft(cookie: string, groupId: string, name = 'Editable WA Draft') {
    const res = await request(app.getHttpServer()).post('/campaigns/whatsapp').set('Cookie', cookie).send({ name, groupId });
    return res.body.campaign;
  }

  it('a draft can be reopened for editing — GET returns every saved field', async () => {
    const { admin } = await connectedAdmin();
    const { groupId } = await groupWithContacts(admin.cookie);
    const template = await syncApprovedTemplate(admin.cookie);
    const draft = await whatsappDraft(admin.cookie, groupId);

    await request(app.getHttpServer())
      .patch(`/campaigns/${draft.id}`)
      .set('Cookie', admin.cookie)
      .send({
        templateId: template.id,
        variableMapping: { body: [{ type: 'static', value: 'Jane' }] },
        testPhoneNumber: '+15551234567',
        sendRatePerMinute: 30,
      });

    const getRes = await request(app.getHttpServer()).get(`/campaigns/${draft.id}`).set('Cookie', admin.cookie);
    expect(getRes.status).toBe(200);
    expect(getRes.body.campaign.status).toBe('DRAFT');
    expect(getRes.body.campaign.templateId).toBe(template.id);
    expect(getRes.body.campaign.templateName).toBe(template.name);
    expect(getRes.body.campaign.variableMapping).toEqual({ body: [{ type: 'static', value: 'Jane' }] });
    expect(getRes.body.campaign.testPhoneNumber).toBe('+15551234567');
    expect(getRes.body.campaign.sendRatePerMinute).toBe(30);
    expect(getRes.body.campaign.groupId).toBe(groupId);
  });

  it('update draft: a PATCH is reflected immediately on both the response and a subsequent GET', async () => {
    const admin = await authenticatedMember('COMPANY_ADMIN');
    const { groupId } = await groupWithContacts(admin.cookie);
    const draft = await whatsappDraft(admin.cookie, groupId, 'Original Name');

    const patchRes = await request(app.getHttpServer())
      .patch(`/campaigns/${draft.id}`)
      .set('Cookie', admin.cookie)
      .send({ name: 'Renamed Draft' });
    expect(patchRes.status).toBe(200);
    expect(patchRes.body.campaign.name).toBe('Renamed Draft');

    const getRes = await request(app.getHttpServer()).get(`/campaigns/${draft.id}`).set('Cookie', admin.cookie);
    expect(getRes.body.campaign.name).toBe('Renamed Draft');
  });

  it('a partial PATCH preserves previously-saved fields it does not touch', async () => {
    const { admin } = await connectedAdmin();
    const { groupId } = await groupWithContacts(admin.cookie);
    const template = await syncApprovedTemplate(admin.cookie, 'preserve_template');
    const draft = await whatsappDraft(admin.cookie, groupId);

    await request(app.getHttpServer())
      .patch(`/campaigns/${draft.id}`)
      .set('Cookie', admin.cookie)
      .send({ templateId: template.id, variableMapping: { body: [{ type: 'static', value: 'Kept' }] }, testPhoneNumber: '+15559876543' });

    // Unrelated later PATCH — only touches `name`.
    const secondPatch = await request(app.getHttpServer())
      .patch(`/campaigns/${draft.id}`)
      .set('Cookie', admin.cookie)
      .send({ name: 'Only Name Changed' });
    expect(secondPatch.status).toBe(200);

    expect(secondPatch.body.campaign.name).toBe('Only Name Changed');
    expect(secondPatch.body.campaign.templateId).toBe(template.id);
    expect(secondPatch.body.campaign.variableMapping).toEqual({ body: [{ type: 'static', value: 'Kept' }] });
    expect(secondPatch.body.campaign.testPhoneNumber).toBe('+15559876543');
  });

  it('cannot edit a campaign once it is QUEUED, RUNNING, COMPLETED, or CANCELLED', async () => {
    const admin = await authenticatedMember('COMPANY_ADMIN');
    const { groupId } = await groupWithContacts(admin.cookie);
    const prisma = getPrisma(app);

    for (const status of ['QUEUED', 'RUNNING', 'COMPLETED', 'CANCELLED'] as const) {
      const draft = await whatsappDraft(admin.cookie, groupId, `Locked ${status}`);
      await prisma.campaign.update({ where: { id: draft.id }, data: { status } });

      const patchRes = await request(app.getHttpServer())
        .patch(`/campaigns/${draft.id}`)
        .set('Cookie', admin.cookie)
        .send({ name: 'Should not apply' });
      expect(patchRes.status).toBe(409);

      const getRes = await request(app.getHttpServer()).get(`/campaigns/${draft.id}`).set('Cookie', admin.cookie);
      expect(getRes.body.campaign.name).toBe(`Locked ${status}`);
    }
  });

  it('a SCHEDULED campaign cannot be edited directly — PATCH still 409s until it is unscheduled', async () => {
    const { admin } = await connectedAdmin();
    const { groupId } = await groupWithContacts(admin.cookie);
    const template = await syncApprovedTemplate(admin.cookie, 'scheduled_lock_template');
    const draft = await whatsappDraft(admin.cookie, groupId, 'To Be Scheduled');
    const scheduledAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();

    await request(app.getHttpServer())
      .patch(`/campaigns/${draft.id}`)
      .set('Cookie', admin.cookie)
      .send({ templateId: template.id, scheduledAt });
    const sendRes = await request(app.getHttpServer()).post(`/campaigns/${draft.id}/send`).set('Cookie', admin.cookie);
    expect(sendRes.status).toBe(200);
    expect(sendRes.body.campaign.status).toBe('SCHEDULED');

    const blockedPatch = await request(app.getHttpServer())
      .patch(`/campaigns/${draft.id}`)
      .set('Cookie', admin.cookie)
      .send({ name: 'Should still be blocked' });
    expect(blockedPatch.status).toBe(409);

    const unscheduleRes = await request(app.getHttpServer())
      .post(`/campaigns/${draft.id}/unschedule`)
      .set('Cookie', admin.cookie);
    expect(unscheduleRes.status).toBe(200);
    expect(unscheduleRes.body.campaign.status).toBe('DRAFT');
    expect(unscheduleRes.body.campaign.scheduledAt).toBeNull();

    const allowedPatch = await request(app.getHttpServer())
      .patch(`/campaigns/${draft.id}`)
      .set('Cookie', admin.cookie)
      .send({ name: 'Now editable again' });
    expect(allowedPatch.status).toBe(200);
    expect(allowedPatch.body.campaign.name).toBe('Now editable again');
  });

  it('unschedule clears previously-materialized recipients and resets the counts', async () => {
    const { admin } = await connectedAdmin();
    const { groupId } = await groupWithContacts(admin.cookie, 3);
    const template = await syncApprovedTemplate(admin.cookie, 'unschedule_recipients_template');
    const draft = await whatsappDraft(admin.cookie, groupId, 'Unschedule Recipients');
    const scheduledAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();

    await request(app.getHttpServer())
      .patch(`/campaigns/${draft.id}`)
      .set('Cookie', admin.cookie)
      .send({ templateId: template.id, scheduledAt });
    await request(app.getHttpServer()).post(`/campaigns/${draft.id}/send`).set('Cookie', admin.cookie);

    const prisma = getPrisma(app);
    const recipientsBefore = await prisma.campaignRecipient.count({ where: { campaignId: draft.id } });
    expect(recipientsBefore).toBe(3);

    const unscheduleRes = await request(app.getHttpServer())
      .post(`/campaigns/${draft.id}/unschedule`)
      .set('Cookie', admin.cookie);
    expect(unscheduleRes.body.campaign.totalRecipients).toBe(0);
    expect(unscheduleRes.body.campaign.eligibleRecipients).toBe(0);

    const recipientsAfter = await prisma.campaignRecipient.count({ where: { campaignId: draft.id } });
    expect(recipientsAfter).toBe(0);
  });

  it('unschedule only works on a SCHEDULED campaign', async () => {
    const admin = await authenticatedMember('COMPANY_ADMIN');
    const { groupId } = await groupWithContacts(admin.cookie);
    const draft = await whatsappDraft(admin.cookie, groupId, 'Still A Draft');

    const res = await request(app.getHttpServer()).post(`/campaigns/${draft.id}/unschedule`).set('Cookie', admin.cookie);
    expect(res.status).toBe(409);
  });

  it('VIEWER cannot edit or unschedule a campaign', async () => {
    const admin = await authenticatedMember('COMPANY_ADMIN');
    const { groupId } = await groupWithContacts(admin.cookie);
    const draft = await whatsappDraft(admin.cookie, groupId, 'Viewer Boundary');

    const viewer = await authenticatedMember('VIEWER');
    const patchRes = await request(app.getHttpServer())
      .patch(`/campaigns/${draft.id}`)
      .set('Cookie', viewer.cookie)
      .send({ name: 'Nope' });
    expect(patchRes.status).toBe(403);

    const unscheduleRes = await request(app.getHttpServer())
      .post(`/campaigns/${draft.id}/unschedule`)
      .set('Cookie', viewer.cookie);
    expect(unscheduleRes.status).toBe(403);
  });

  it('workspace isolation: another workspace cannot view, edit, or unschedule this campaign', async () => {
    const adminA = await authenticatedMember('COMPANY_ADMIN');
    const { groupId } = await groupWithContacts(adminA.cookie);
    const draft = await whatsappDraft(adminA.cookie, groupId, 'Isolated Draft');

    const adminB = await authenticatedMember('COMPANY_ADMIN');

    const getRes = await request(app.getHttpServer()).get(`/campaigns/${draft.id}`).set('Cookie', adminB.cookie);
    expect(getRes.status).toBe(404);

    const patchRes = await request(app.getHttpServer())
      .patch(`/campaigns/${draft.id}`)
      .set('Cookie', adminB.cookie)
      .send({ name: 'Hijacked' });
    expect(patchRes.status).toBe(404);

    const unscheduleRes = await request(app.getHttpServer())
      .post(`/campaigns/${draft.id}/unschedule`)
      .set('Cookie', adminB.cookie);
    expect(unscheduleRes.status).toBe(404);
  });

  it('a full WhatsApp draft edit round-trip persists every WhatsApp-specific field', async () => {
    const { admin } = await connectedAdmin();
    const connectionId = (await request(app.getHttpServer()).get('/whatsapp/connection').set('Cookie', admin.cookie)).body
      .connection.id;
    const { groupId, groupName } = await groupWithContacts(admin.cookie);
    const otherGroup = await groupWithContacts(admin.cookie);
    const template = await syncApprovedTemplate(admin.cookie, 'wa_full_edit_template');
    const draft = await whatsappDraft(admin.cookie, groupId, 'WA Full Edit');

    const patchRes = await request(app.getHttpServer())
      .patch(`/campaigns/${draft.id}`)
      .set('Cookie', admin.cookie)
      .send({
        name: 'WA Full Edit — Updated',
        groupId: otherGroup.groupId,
        connectionId,
        templateId: template.id,
        headerMediaUrl: 'https://example.com/header.jpg',
        variableMapping: { body: [{ type: 'contact_field', field: 'name' }] },
        testPhoneNumber: '+15551230000',
        sendRatePerMinute: 45,
      });

    expect(patchRes.status).toBe(200);
    const campaign = patchRes.body.campaign;
    expect(campaign.name).toBe('WA Full Edit — Updated');
    expect(campaign.groupId).toBe(otherGroup.groupId);
    expect(campaign.connectionId).toBe(connectionId);
    expect(campaign.templateId).toBe(template.id);
    expect(campaign.headerMediaUrl).toBe('https://example.com/header.jpg');
    expect(campaign.variableMapping).toEqual({ body: [{ type: 'contact_field', field: 'name' }] });
    expect(campaign.testPhoneNumber).toBe('+15551230000');
    expect(campaign.sendRatePerMinute).toBe(45);
    expect(campaign.groupId).not.toBe(groupId);
    void groupName;
  });
});
