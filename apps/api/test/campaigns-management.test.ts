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
import { CampaignDispatchService } from '../src/campaigns/campaign-dispatch.service';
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

describe('Campaigns: management (delete, duplicate, retry-failed) and reporting', () => {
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

  async function importContacts(cookie: string, rows: Array<{ name: string; phone: string; email?: string }>) {
    const groupName = `Mgmt Group ${randomUUID()}`;
    const res = await request(app.getHttpServer())
      .post('/contacts/import')
      .set('Cookie', cookie)
      .send({ rows, group: { mode: 'new', name: groupName }, dryRun: false });
    if (res.status !== 200) {
      throw new Error(`Failed to seed group: ${res.status} ${JSON.stringify(res.body)}`);
    }
    return { groupId: res.body.result.groupId as string, groupName };
  }

  async function groupWithContacts(cookie: string, count = 2) {
    const rows = Array.from({ length: count }).map((_, i) => ({ name: `Contact ${i}`, phone: uniquePkPhone() }));
    return importContacts(cookie, rows);
  }

  async function contactsInGroup(groupId: string) {
    const prisma = getPrisma(app);
    return prisma.contact.findMany({ where: { groups: { some: { groupId } } } });
  }

  async function syncApprovedTemplate(cookie: string, name = 'mgmt_template') {
    fakeMeta.templates = [
      { id: `meta-${name}`, name, language: 'en_US', status: 'APPROVED', components: [{ type: 'BODY', text: 'Hi {{1}}!' }] },
    ];
    const res = await request(app.getHttpServer()).post('/templates/sync').set('Cookie', cookie);
    if (res.status !== 200) throw new Error('Failed to sync template');
    return res.body.templates.find((t: { name: string }) => t.name === name);
  }

  async function whatsappDraft(cookie: string, groupId: string, name = 'Mgmt WA Draft') {
    const res = await request(app.getHttpServer()).post('/campaigns/whatsapp').set('Cookie', cookie).send({ name, groupId });
    return res.body.campaign;
  }

  // --- Delete draft ---

  describe('delete draft', () => {
    it('deletes a draft campaign', async () => {
      const admin = await authenticatedMember('COMPANY_ADMIN');
      const { groupId } = await groupWithContacts(admin.cookie);
      const draft = await whatsappDraft(admin.cookie, groupId);

      const deleteRes = await request(app.getHttpServer()).delete(`/campaigns/${draft.id}`).set('Cookie', admin.cookie);
      expect(deleteRes.status).toBe(200);
      expect(deleteRes.body.success).toBe(true);

      const getRes = await request(app.getHttpServer()).get(`/campaigns/${draft.id}`).set('Cookie', admin.cookie);
      expect(getRes.status).toBe(404);
    });

    it('rejects deleting a campaign that is not a draft', async () => {
      const admin = await authenticatedMember('COMPANY_ADMIN');
      const { groupId } = await groupWithContacts(admin.cookie);
      const draft = await whatsappDraft(admin.cookie, groupId);
      const prisma = getPrisma(app);
      await prisma.campaign.update({ where: { id: draft.id }, data: { status: 'QUEUED' } });

      const deleteRes = await request(app.getHttpServer()).delete(`/campaigns/${draft.id}`).set('Cookie', admin.cookie);
      expect(deleteRes.status).toBe(409);

      const getRes = await request(app.getHttpServer()).get(`/campaigns/${draft.id}`).set('Cookie', admin.cookie);
      expect(getRes.status).toBe(200);
    });

    it('VIEWER cannot delete a draft', async () => {
      const admin = await authenticatedMember('COMPANY_ADMIN');
      const { groupId } = await groupWithContacts(admin.cookie);
      const draft = await whatsappDraft(admin.cookie, groupId);

      const viewer = await authenticatedMember('VIEWER');
      const deleteRes = await request(app.getHttpServer()).delete(`/campaigns/${draft.id}`).set('Cookie', viewer.cookie);
      expect(deleteRes.status).toBe(403);
    });

    it('workspace isolation: another workspace cannot delete this draft', async () => {
      const adminA = await authenticatedMember('COMPANY_ADMIN');
      const { groupId } = await groupWithContacts(adminA.cookie);
      const draft = await whatsappDraft(adminA.cookie, groupId);
      const adminB = await authenticatedMember('COMPANY_ADMIN');

      const deleteRes = await request(app.getHttpServer()).delete(`/campaigns/${draft.id}`).set('Cookie', adminB.cookie);
      expect(deleteRes.status).toBe(404);

      const getRes = await request(app.getHttpServer()).get(`/campaigns/${draft.id}`).set('Cookie', adminA.cookie);
      expect(getRes.status).toBe(200);
    });
  });

  // --- Duplicate ---

  describe('duplicate', () => {
    it('duplicates a WhatsApp draft with every field, and never copies recipients', async () => {
      const { admin } = await connectedAdmin();
      const connectionId = (await request(app.getHttpServer()).get('/whatsapp/connection').set('Cookie', admin.cookie)).body
        .connection.id;
      const { groupId } = await groupWithContacts(admin.cookie);
      const template = await syncApprovedTemplate(admin.cookie, 'dup_wa_template');
      const draft = await whatsappDraft(admin.cookie, groupId, 'WA Duplicate Source');
      await request(app.getHttpServer())
        .patch(`/campaigns/${draft.id}`)
        .set('Cookie', admin.cookie)
        .send({
          connectionId,
          templateId: template.id,
          headerMediaUrl: 'https://example.com/header.jpg',
          variableMapping: { body: [{ type: 'static', value: 'Hi' }] },
          testPhoneNumber: '+15551230000',
          sendRatePerMinute: 45,
        });

      const dupRes = await request(app.getHttpServer()).post(`/campaigns/${draft.id}/duplicate`).set('Cookie', admin.cookie);
      expect(dupRes.status).toBe(201);
      const copy = dupRes.body.campaign;
      expect(copy.id).not.toBe(draft.id);
      expect(copy.name).toBe('WA Duplicate Source (copy)');
      expect(copy.status).toBe('DRAFT');
      expect(copy.groupId).toBe(groupId);
      expect(copy.connectionId).toBe(connectionId);
      expect(copy.templateId).toBe(template.id);
      expect(copy.headerMediaUrl).toBe('https://example.com/header.jpg');
      expect(copy.variableMapping).toEqual({ body: [{ type: 'static', value: 'Hi' }] });
      expect(copy.testPhoneNumber).toBe('+15551230000');
      expect(copy.sendRatePerMinute).toBe(45);

      const prisma = getPrisma(app);
      const recipientCount = await prisma.campaignRecipient.count({ where: { campaignId: copy.id } });
      expect(recipientCount).toBe(0);
    });

    it('duplicates a completed campaign into a fresh draft, without copying recipients or lifecycle timestamps', async () => {
      const { admin } = await connectedAdmin();
      const { groupId } = await groupWithContacts(admin.cookie, 2);
      const template = await syncApprovedTemplate(admin.cookie, 'dup_completed_template');
      const draft = await whatsappDraft(admin.cookie, groupId, 'To Be Completed Then Duplicated');
      await request(app.getHttpServer()).patch(`/campaigns/${draft.id}`).set('Cookie', admin.cookie).send({ templateId: template.id });
      await request(app.getHttpServer()).post(`/campaigns/${draft.id}/send`).set('Cookie', admin.cookie);
      await app.get(CampaignDispatchService).processTick(draft.id);

      const sourceGetRes = await request(app.getHttpServer()).get(`/campaigns/${draft.id}`).set('Cookie', admin.cookie);
      expect(sourceGetRes.body.campaign.status).toBe('COMPLETED');

      const dupRes = await request(app.getHttpServer()).post(`/campaigns/${draft.id}/duplicate`).set('Cookie', admin.cookie);
      expect(dupRes.status).toBe(201);
      const copy = dupRes.body.campaign;
      expect(copy.status).toBe('DRAFT');
      expect(copy.scheduledAt).toBeNull();
      expect(copy.startedAt).toBeNull();
      expect(copy.completedAt).toBeNull();
      expect(copy.totalRecipients).toBe(0);
      expect(copy.eligibleRecipients).toBe(0);

      const prisma = getPrisma(app);
      const recipientCount = await prisma.campaignRecipient.count({ where: { campaignId: copy.id } });
      expect(recipientCount).toBe(0);
    });

    it('rejects duplicating an Email campaign — Email campaigns are no longer supported', async () => {
      const admin = await authenticatedMember('COMPANY_ADMIN');
      const { groupId } = await groupWithContacts(admin.cookie);
      const prisma = getPrisma(app);
      const draft = await whatsappDraft(admin.cookie, groupId, 'Legacy Email Campaign');
      await prisma.campaign.update({ where: { id: draft.id }, data: { channel: 'EMAIL' } });

      const dupRes = await request(app.getHttpServer()).post(`/campaigns/${draft.id}/duplicate`).set('Cookie', admin.cookie);
      expect(dupRes.status).toBe(409);
    });

    it('VIEWER cannot duplicate a campaign', async () => {
      const admin = await authenticatedMember('COMPANY_ADMIN');
      const { groupId } = await groupWithContacts(admin.cookie);
      const draft = await whatsappDraft(admin.cookie, groupId);
      const viewer = await authenticatedMember('VIEWER');

      const dupRes = await request(app.getHttpServer()).post(`/campaigns/${draft.id}/duplicate`).set('Cookie', viewer.cookie);
      expect(dupRes.status).toBe(403);
    });

    it('workspace isolation: another workspace cannot duplicate this campaign', async () => {
      const adminA = await authenticatedMember('COMPANY_ADMIN');
      const { groupId } = await groupWithContacts(adminA.cookie);
      const draft = await whatsappDraft(adminA.cookie, groupId);
      const adminB = await authenticatedMember('COMPANY_ADMIN');

      const dupRes = await request(app.getHttpServer()).post(`/campaigns/${draft.id}/duplicate`).set('Cookie', adminB.cookie);
      expect(dupRes.status).toBe(404);
    });
  });

  // --- Retry failed ---

  describe('retry failed', () => {
    it('resets FAILED recipients to QUEUED and reactivates a COMPLETED campaign so a tick can resend them', async () => {
      const { admin } = await connectedAdmin();
      const { groupId } = await groupWithContacts(admin.cookie, 3);
      const template = await syncApprovedTemplate(admin.cookie, 'retry_template');
      const draft = await whatsappDraft(admin.cookie, groupId, 'Retry Failed Campaign');
      await request(app.getHttpServer()).patch(`/campaigns/${draft.id}`).set('Cookie', admin.cookie).send({ templateId: template.id });
      await request(app.getHttpServer()).post(`/campaigns/${draft.id}/send`).set('Cookie', admin.cookie);
      await app.get(CampaignDispatchService).processTick(draft.id);

      const prisma = getPrisma(app);
      const recipients = await prisma.campaignRecipient.findMany({ where: { campaignId: draft.id } });
      expect(recipients).toHaveLength(3);
      expect(recipients.every((r) => r.status === 'SENT')).toBe(true);

      const toFail = recipients.slice(0, 2).map((r) => r.id);
      await prisma.campaignRecipient.updateMany({
        where: { id: { in: toFail } },
        data: { status: 'FAILED', failureReason: 'Simulated failure for test', failedAt: new Date() },
      });

      const retryRes = await request(app.getHttpServer()).post(`/campaigns/${draft.id}/retry-failed`).set('Cookie', admin.cookie);
      expect(retryRes.status).toBe(200);
      expect(retryRes.body.campaign.status).toBe('QUEUED');
      expect(retryRes.body.campaign.completedAt).toBeNull();

      const resetRows = await prisma.campaignRecipient.findMany({ where: { id: { in: toFail } } });
      expect(resetRows.every((r) => r.status === 'QUEUED')).toBe(true);
      expect(resetRows.every((r) => r.failureReason === null)).toBe(true);
      expect(resetRows.every((r) => r.failedAt === null)).toBe(true);

      await app.get(CampaignDispatchService).processTick(draft.id);
      const reportRes = await request(app.getHttpServer())
        .get(`/campaigns/${draft.id}/report`)
        .set('Cookie', admin.cookie);
      expect(reportRes.body.report.status).toBe('COMPLETED');
      expect(reportRes.body.report.counts.SENT).toBe(3);
    });

    it('rejects retry when there are no failed recipients', async () => {
      const { admin } = await connectedAdmin();
      const { groupId } = await groupWithContacts(admin.cookie, 1);
      const template = await syncApprovedTemplate(admin.cookie, 'retry_none_template');
      const draft = await whatsappDraft(admin.cookie, groupId, 'No Failures Campaign');
      await request(app.getHttpServer()).patch(`/campaigns/${draft.id}`).set('Cookie', admin.cookie).send({ templateId: template.id });
      await request(app.getHttpServer()).post(`/campaigns/${draft.id}/send`).set('Cookie', admin.cookie);
      await app.get(CampaignDispatchService).processTick(draft.id);

      const retryRes = await request(app.getHttpServer()).post(`/campaigns/${draft.id}/retry-failed`).set('Cookie', admin.cookie);
      expect(retryRes.status).toBe(409);
    });

    it('rejects retry on DRAFT, SCHEDULED, and CANCELLED campaigns even if failed rows exist', async () => {
      const { admin } = await connectedAdmin();
      const prisma = getPrisma(app);

      // DRAFT
      const { groupId: groupA } = await groupWithContacts(admin.cookie, 1);
      const [contactA] = await contactsInGroup(groupA);
      const draftA = await whatsappDraft(admin.cookie, groupA, 'Draft Blocked Retry');
      await prisma.campaignRecipient.create({
        data: {
          organizationId: admin.organizationId,
          companyId: admin.companyId,
          campaignId: draftA.id,
          contactId: contactA.id,
          destination: contactA.waId,
          status: 'FAILED',
          failureReason: 'x',
          failedAt: new Date(),
        },
      });
      const retryDraft = await request(app.getHttpServer()).post(`/campaigns/${draftA.id}/retry-failed`).set('Cookie', admin.cookie);
      expect(retryDraft.status).toBe(409);
      expect(retryDraft.body.message).toContain('DRAFT');

      // SCHEDULED
      const { groupId: groupB } = await groupWithContacts(admin.cookie, 1);
      const template = await syncApprovedTemplate(admin.cookie, 'retry_scheduled_template');
      const draftB = await whatsappDraft(admin.cookie, groupB, 'Scheduled Blocked Retry');
      const scheduledAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
      await request(app.getHttpServer())
        .patch(`/campaigns/${draftB.id}`)
        .set('Cookie', admin.cookie)
        .send({ templateId: template.id, scheduledAt });
      await request(app.getHttpServer()).post(`/campaigns/${draftB.id}/send`).set('Cookie', admin.cookie);
      await prisma.campaignRecipient.updateMany({
        where: { campaignId: draftB.id },
        data: { status: 'FAILED', failureReason: 'x', failedAt: new Date() },
      });
      const retryScheduled = await request(app.getHttpServer()).post(`/campaigns/${draftB.id}/retry-failed`).set('Cookie', admin.cookie);
      expect(retryScheduled.status).toBe(409);
      expect(retryScheduled.body.message).toContain('SCHEDULED');

      // CANCELLED
      const { groupId: groupC } = await groupWithContacts(admin.cookie, 1);
      const [contactC] = await contactsInGroup(groupC);
      const draftC = await whatsappDraft(admin.cookie, groupC, 'Cancelled Blocked Retry');
      await request(app.getHttpServer()).post(`/campaigns/${draftC.id}/cancel`).set('Cookie', admin.cookie);
      await prisma.campaignRecipient.create({
        data: {
          organizationId: admin.organizationId,
          companyId: admin.companyId,
          campaignId: draftC.id,
          contactId: contactC.id,
          destination: contactC.waId,
          status: 'FAILED',
          failureReason: 'x',
          failedAt: new Date(),
        },
      });
      const retryCancelled = await request(app.getHttpServer()).post(`/campaigns/${draftC.id}/retry-failed`).set('Cookie', admin.cookie);
      expect(retryCancelled.status).toBe(409);
      expect(retryCancelled.body.message).toContain('CANCELLED');
    });

    it('VIEWER cannot retry failed recipients', async () => {
      const admin = await authenticatedMember('COMPANY_ADMIN');
      const { groupId } = await groupWithContacts(admin.cookie);
      const draft = await whatsappDraft(admin.cookie, groupId);
      const viewer = await authenticatedMember('VIEWER');

      const retryRes = await request(app.getHttpServer()).post(`/campaigns/${draft.id}/retry-failed`).set('Cookie', viewer.cookie);
      expect(retryRes.status).toBe(403);
    });

    it('workspace isolation: another workspace cannot retry this campaign', async () => {
      const adminA = await authenticatedMember('COMPANY_ADMIN');
      const { groupId } = await groupWithContacts(adminA.cookie);
      const draft = await whatsappDraft(adminA.cookie, groupId);
      const adminB = await authenticatedMember('COMPANY_ADMIN');

      const retryRes = await request(app.getHttpServer()).post(`/campaigns/${draft.id}/retry-failed`).set('Cookie', adminB.cookie);
      expect(retryRes.status).toBe(404);
    });
  });

  // --- Enriched report: excludedRecipients ---

  describe('enriched report', () => {
    it('reports excludedRecipients for a WhatsApp campaign (opted-out contacts)', async () => {
      const { admin } = await connectedAdmin();
      const { groupId } = await groupWithContacts(admin.cookie, 3);
      const contacts = await contactsInGroup(groupId);
      const prisma = getPrisma(app);
      await prisma.contact.update({ where: { id: contacts[0].id }, data: { whatsappOptedOutAt: new Date() } });

      const template = await syncApprovedTemplate(admin.cookie, 'report_excluded_wa_template');
      const draft = await whatsappDraft(admin.cookie, groupId, 'Excluded Report WA');
      await request(app.getHttpServer()).patch(`/campaigns/${draft.id}`).set('Cookie', admin.cookie).send({ templateId: template.id });
      await request(app.getHttpServer()).post(`/campaigns/${draft.id}/audience-preview`).set('Cookie', admin.cookie);

      const reportRes = await request(app.getHttpServer()).get(`/campaigns/${draft.id}/report`).set('Cookie', admin.cookie);
      expect(reportRes.status).toBe(200);
      expect(reportRes.body.report.totalRecipients).toBe(3);
      expect(reportRes.body.report.eligibleRecipients).toBe(2);
      expect(reportRes.body.report.excludedRecipients).toBe(1);
    });

  });

  // --- Enriched audience preview: samples + reasons ---

  describe('enriched audience preview', () => {
    it('WhatsApp preview returns sample eligible/excluded contacts with reasons', async () => {
      const { admin } = await connectedAdmin();
      const { groupId } = await groupWithContacts(admin.cookie, 3);
      const contacts = await contactsInGroup(groupId);
      const prisma = getPrisma(app);
      await prisma.contact.update({ where: { id: contacts[0].id }, data: { whatsappOptedOutAt: new Date() } });

      const draft = await whatsappDraft(admin.cookie, groupId, 'Sample Preview WA');
      const previewRes = await request(app.getHttpServer())
        .post(`/campaigns/${draft.id}/audience-preview`)
        .set('Cookie', admin.cookie);

      expect(previewRes.status).toBe(200);
      const { preview } = previewRes.body;
      expect(preview.sampleEligible).toHaveLength(2);
      expect(preview.sampleExcluded).toHaveLength(1);
      expect(preview.sampleExcluded[0].exclusionReason).toBe('Opted out of WhatsApp messages');
      expect(preview.sampleExcluded[0].id).toBe(contacts[0].id);
      expect(preview.sampleEligible.every((c: { exclusionReason: string | null }) => c.exclusionReason === null)).toBe(true);
    });

    it('rejects an audience preview for an Email campaign — Email campaigns are no longer supported', async () => {
      const admin = await authenticatedMember('COMPANY_ADMIN');
      const { groupId } = await groupWithContacts(admin.cookie, 2);
      const prisma = getPrisma(app);
      const draft = await whatsappDraft(admin.cookie, groupId, 'Legacy Email Preview');
      await prisma.campaign.update({ where: { id: draft.id }, data: { channel: 'EMAIL' } });

      const previewRes = await request(app.getHttpServer())
        .post(`/campaigns/${draft.id}/audience-preview`)
        .set('Cookie', admin.cookie);
      expect(previewRes.status).toBe(409);
    });
  });
});
