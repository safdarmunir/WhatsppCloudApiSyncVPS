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

/**
 * Regression suite for the removal of Email campaigns (WhatsApp-only
 * platform). Confirms: the Email creation/sender/SMTP-test routes are gone
 * entirely; Campaign Settings no longer exposes email fields; a
 * pre-existing EMAIL-channel campaign (simulated here via a direct Prisma
 * write, since there's no longer any API path that can create one) stays
 * readable but every mutating/sending action on it is rejected; and the
 * ordinary WhatsApp campaign flow and workspace isolation are unaffected.
 */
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

describe('Campaigns: WhatsApp-only regression (Email campaigns removed)', () => {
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
    const groupName = `WA-Only Group ${randomUUID()}`;
    const rows = Array.from({ length: count }).map((_, i) => ({ name: `Contact ${i}`, phone: uniquePkPhone() }));
    const res = await request(app.getHttpServer())
      .post('/contacts/import')
      .set('Cookie', cookie)
      .send({ rows, group: { mode: 'new', name: groupName }, dryRun: false });
    if (res.status !== 200) {
      throw new Error(`Failed to seed group: ${res.status} ${JSON.stringify(res.body)}`);
    }
    return { groupId: res.body.result.groupId as string };
  }

  async function syncApprovedTemplate(cookie: string, name = 'wa_only_template') {
    fakeMeta.templates = [
      { id: `meta-${name}`, name, language: 'en_US', status: 'APPROVED', components: [{ type: 'BODY', text: 'Hi {{1}}!' }] },
    ];
    const res = await request(app.getHttpServer()).post('/templates/sync').set('Cookie', cookie);
    if (res.status !== 200) throw new Error('Failed to sync template');
    return res.body.templates.find((t: { name: string }) => t.name === name);
  }

  async function whatsappDraft(cookie: string, groupId: string, name = 'WA-Only Draft') {
    const res = await request(app.getHttpServer()).post('/campaigns/whatsapp').set('Cookie', cookie).send({ name, groupId });
    return res.body.campaign;
  }

  /** Simulates a Campaign row left over from before Email campaigns were removed — no API path can create one anymore. */
  async function legacyEmailCampaign(admin: SeededMember, groupId: string, name = 'Legacy Email Campaign') {
    const prisma = getPrisma(app);
    const draft = await whatsappDraft(admin.cookie, groupId, name);
    await prisma.campaign.update({ where: { id: draft.id }, data: { channel: 'EMAIL' } });
    return draft;
  }

  describe('removed routes', () => {
    it('POST /campaigns/email no longer exists', async () => {
      const admin = await authenticatedMember('COMPANY_ADMIN');
      const { groupId } = await groupWithContacts(admin.cookie, 1);
      const res = await request(app.getHttpServer()).post('/campaigns/email').set('Cookie', admin.cookie).send({ name: 'x', groupId });
      expect(res.status).toBe(404);
    });

    it('GET /email-senders no longer exists', async () => {
      const admin = await authenticatedMember('COMPANY_ADMIN');
      const res = await request(app.getHttpServer()).get('/email-senders').set('Cookie', admin.cookie);
      expect(res.status).toBe(404);
    });

    it('POST /email-senders no longer exists', async () => {
      const admin = await authenticatedMember('COMPANY_ADMIN');
      const res = await request(app.getHttpServer())
        .post('/email-senders')
        .set('Cookie', admin.cookie)
        .send({
          fromName: 'X',
          fromEmail: 'x@example.com',
          smtpHost: 'localhost',
          smtpPort: 2525,
          smtpUsername: 'x',
          smtpPassword: 'y',
          encryptionMode: 'NONE',
        });
      expect(res.status).toBe(404);
    });

    it('POST /campaigns/settings/test-smtp no longer exists', async () => {
      const admin = await authenticatedMember('COMPANY_ADMIN');
      const res = await request(app.getHttpServer())
        .post('/campaigns/settings/test-smtp')
        .set('Cookie', admin.cookie)
        .send({ smtpHost: 'localhost', smtpPort: 2525, smtpUsername: 'x', smtpPassword: 'y', encryptionMode: 'NONE' });
      expect(res.status).toBe(404);
    });
  });

  describe('campaign settings no longer expose email fields', () => {
    it('GET /campaigns/settings response has no email fields', async () => {
      const admin = await authenticatedMember('COMPANY_ADMIN');
      const res = await request(app.getHttpServer()).get('/campaigns/settings').set('Cookie', admin.cookie);
      expect(res.status).toBe(200);
      expect(res.body.settings).not.toHaveProperty('defaultEmailSenderId');
      expect(res.body.settings).not.toHaveProperty('emailRatePerMinute');
    });

    it('PATCH /campaigns/settings ignores any email fields sent and never returns them', async () => {
      const admin = await authenticatedMember('COMPANY_ADMIN');
      const res = await request(app.getHttpServer())
        .patch('/campaigns/settings')
        .set('Cookie', admin.cookie)
        .send({ defaultWhatsappSendRatePerMinute: 45, defaultEmailSenderId: 'ignored', emailRatePerMinute: 999 });
      expect(res.status).toBe(200);
      expect(res.body.settings.defaultWhatsappSendRatePerMinute).toBe(45);
      expect(res.body.settings).not.toHaveProperty('defaultEmailSenderId');
      expect(res.body.settings).not.toHaveProperty('emailRatePerMinute');
    });
  });

  describe('a pre-existing (legacy) EMAIL campaign stays readable but cannot be mutated or sent', () => {
    it('remains visible in list, detail, and report', async () => {
      const admin = await authenticatedMember('COMPANY_ADMIN');
      const { groupId } = await groupWithContacts(admin.cookie, 1);
      const legacy = await legacyEmailCampaign(admin, groupId);

      const listRes = await request(app.getHttpServer()).get('/campaigns').set('Cookie', admin.cookie);
      expect(listRes.status).toBe(200);
      expect(listRes.body.campaigns.some((c: { id: string }) => c.id === legacy.id)).toBe(true);

      const getRes = await request(app.getHttpServer()).get(`/campaigns/${legacy.id}`).set('Cookie', admin.cookie);
      expect(getRes.status).toBe(200);
      expect(getRes.body.campaign.channel).toBe('EMAIL');

      const reportRes = await request(app.getHttpServer()).get(`/campaigns/${legacy.id}/report`).set('Cookie', admin.cookie);
      expect(reportRes.status).toBe(200);
    });

    it('rejects PATCH (edit)', async () => {
      const admin = await authenticatedMember('COMPANY_ADMIN');
      const { groupId } = await groupWithContacts(admin.cookie, 1);
      const legacy = await legacyEmailCampaign(admin, groupId);

      const res = await request(app.getHttpServer()).patch(`/campaigns/${legacy.id}`).set('Cookie', admin.cookie).send({ name: 'Renamed' });
      expect(res.status).toBe(409);
      expect(res.body.message).toContain('Email campaigns are no longer supported');
    });

    it('rejects audience-preview, test, and send', async () => {
      const admin = await authenticatedMember('COMPANY_ADMIN');
      const { groupId } = await groupWithContacts(admin.cookie, 1);
      const legacy = await legacyEmailCampaign(admin, groupId);

      const previewRes = await request(app.getHttpServer()).post(`/campaigns/${legacy.id}/audience-preview`).set('Cookie', admin.cookie);
      expect(previewRes.status).toBe(409);

      const testRes = await request(app.getHttpServer()).post(`/campaigns/${legacy.id}/test`).set('Cookie', admin.cookie);
      expect(testRes.status).toBe(409);

      const sendRes = await request(app.getHttpServer()).post(`/campaigns/${legacy.id}/send`).set('Cookie', admin.cookie);
      expect(sendRes.status).toBe(409);
    });

    it('rejects duplicate and retry-failed', async () => {
      const admin = await authenticatedMember('COMPANY_ADMIN');
      const { groupId } = await groupWithContacts(admin.cookie, 1);
      const legacy = await legacyEmailCampaign(admin, groupId);

      const dupRes = await request(app.getHttpServer()).post(`/campaigns/${legacy.id}/duplicate`).set('Cookie', admin.cookie);
      expect(dupRes.status).toBe(409);

      const retryRes = await request(app.getHttpServer()).post(`/campaigns/${legacy.id}/retry-failed`).set('Cookie', admin.cookie);
      expect(retryRes.status).toBe(409);
    });

    it('still allows deleting it (DRAFT cleanup) and unscheduling it (safety valve)', async () => {
      const admin = await authenticatedMember('COMPANY_ADMIN');
      const { groupId: groupA } = await groupWithContacts(admin.cookie, 1);
      const legacyDraft = await legacyEmailCampaign(admin, groupA, 'Legacy Email Draft To Delete');
      const deleteRes = await request(app.getHttpServer()).delete(`/campaigns/${legacyDraft.id}`).set('Cookie', admin.cookie);
      expect(deleteRes.status).toBe(200);

      const { groupId: groupB } = await groupWithContacts(admin.cookie, 1);
      const legacyScheduled = await legacyEmailCampaign(admin, groupB, 'Legacy Email Scheduled');
      const prisma = getPrisma(app);
      await prisma.campaign.update({ where: { id: legacyScheduled.id }, data: { status: 'SCHEDULED' } });
      const unscheduleRes = await request(app.getHttpServer()).post(`/campaigns/${legacyScheduled.id}/unschedule`).set('Cookie', admin.cookie);
      expect(unscheduleRes.status).toBe(200);
      expect(unscheduleRes.body.campaign.status).toBe('DRAFT');
    });
  });

  describe('workspace isolation is unaffected', () => {
    it('another workspace cannot view a legacy EMAIL campaign either', async () => {
      const adminA = await authenticatedMember('COMPANY_ADMIN');
      const { groupId } = await groupWithContacts(adminA.cookie, 1);
      const legacy = await legacyEmailCampaign(adminA, groupId);
      const adminB = await authenticatedMember('COMPANY_ADMIN');

      const getRes = await request(app.getHttpServer()).get(`/campaigns/${legacy.id}`).set('Cookie', adminB.cookie);
      expect(getRes.status).toBe(404);

      const patchRes = await request(app.getHttpServer()).patch(`/campaigns/${legacy.id}`).set('Cookie', adminB.cookie).send({ name: 'x' });
      expect(patchRes.status).toBe(404);
    });
  });

  describe('the ordinary WhatsApp campaign flow is unaffected', () => {
    it('create, edit, schedule/send, and report all still work end to end', async () => {
      const { admin } = await connectedAdmin();
      const { groupId } = await groupWithContacts(admin.cookie, 2);
      const template = await syncApprovedTemplate(admin.cookie);
      const draft = await whatsappDraft(admin.cookie, groupId, 'WA-Only End To End');
      expect(draft.status).toBe('DRAFT');
      expect(draft.channel).toBe('WHATSAPP');

      const patchRes = await request(app.getHttpServer())
        .patch(`/campaigns/${draft.id}`)
        .set('Cookie', admin.cookie)
        .send({ templateId: template.id, sendRatePerMinute: 30 });
      expect(patchRes.status).toBe(200);

      const previewRes = await request(app.getHttpServer()).post(`/campaigns/${draft.id}/audience-preview`).set('Cookie', admin.cookie);
      expect(previewRes.status).toBe(200);
      expect(previewRes.body.preview.eligibleRecipients).toBe(2);

      const sendRes = await request(app.getHttpServer()).post(`/campaigns/${draft.id}/send`).set('Cookie', admin.cookie);
      expect(sendRes.status).toBe(200);
      expect(sendRes.body.campaign.status).toBe('QUEUED');

      const reportRes = await request(app.getHttpServer()).get(`/campaigns/${draft.id}/report`).set('Cookie', admin.cookie);
      expect(reportRes.status).toBe(200);
      expect(reportRes.body.report.totalRecipients).toBe(2);
    });
  });
});
