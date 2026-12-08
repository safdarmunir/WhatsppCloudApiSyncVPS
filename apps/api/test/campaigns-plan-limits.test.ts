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
  UploadedMedia,
} from '../src/whatsapp/meta-graph-client';
import { RateLimitGuard } from '../src/common/rate-limit.guard';
import { createTestApp, getPrisma, loginAndGetCookie, seedOrgWithUser, selectWorkspace, type SeededMember } from './helpers';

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

describe('Campaigns: plan limit enforcement', () => {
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

  async function subscribeToPlan(organizationId: string, companyId: string, planCode: string) {
    const prisma = getPrisma(app);
    const plan = await prisma.plan.findUniqueOrThrow({ where: { code: planCode } });
    await prisma.workspaceSubscription.create({
      data: { organizationId, companyId, planId: plan.id, status: 'ACTIVE', activatedAt: new Date() },
    });
    return plan;
  }

  async function groupWithContacts(cookie: string, count: number) {
    const groupName = `Plan Limit Group ${randomUUID()}`;
    const rows = Array.from({ length: count }).map((_, i) => ({ name: `Contact ${i}`, phone: uniquePkPhone() }));
    const res = await request(app.getHttpServer())
      .post('/contacts/import')
      .set('Cookie', cookie)
      .send({ rows, group: { mode: 'new', name: groupName }, dryRun: false });
    return { groupId: res.body.result.groupId as string };
  }

  it('a workspace with no subscription/plan row at all is treated as unlimited (legacy/test convention)', async () => {
    const admin = await authenticatedMember('COMPANY_ADMIN');
    const { groupId } = await groupWithContacts(admin.cookie, 1);
    const res = await request(app.getHttpServer()).post('/campaigns/whatsapp').set('Cookie', admin.cookie).send({ name: 'No Plan', groupId });
    expect(res.status).toBe(201);
  });

  it('enforces the plan\'s max campaigns (campaignLimit) at draft creation', async () => {
    const admin = await authenticatedMember('COMPANY_ADMIN');
    await subscribeToPlan(admin.organizationId, admin.companyId, 'starter'); // campaignLimit: 0
    const { groupId } = await groupWithContacts(admin.cookie, 1);

    const res = await request(app.getHttpServer()).post('/campaigns/whatsapp').set('Cookie', admin.cookie).send({ name: 'Blocked', groupId });
    expect(res.status).toBe(403);
  });

  it('effective max recipients per campaign is min(plan limit, workspace setting) — the workspace setting can only tighten it', async () => {
    const admin = await authenticatedMember('COMPANY_ADMIN');
    await subscribeToPlan(admin.organizationId, admin.companyId, 'professional'); // maxRecipientsPerCampaign: 2000
    const payload = manualConnectionPayload();
    await request(app.getHttpServer()).post('/whatsapp/connection/manual').set('Cookie', admin.cookie).send(payload);
    fakeMeta.templates = [{ id: 't1', name: 'limit_template', language: 'en_US', status: 'APPROVED', components: [] }];
    await request(app.getHttpServer()).post('/templates/sync').set('Cookie', admin.cookie);
    const template = (await request(app.getHttpServer()).get('/templates').set('Cookie', admin.cookie)).body.templates[0];

    await request(app.getHttpServer())
      .patch('/campaigns/settings')
      .set('Cookie', admin.cookie)
      .send({ maxRecipientsPerCampaign: 1 });

    const { groupId } = await groupWithContacts(admin.cookie, 2);
    const draft = await request(app.getHttpServer()).post('/campaigns/whatsapp').set('Cookie', admin.cookie).send({ name: 'Over Limit', groupId });
    await request(app.getHttpServer()).patch(`/campaigns/${draft.body.campaign.id}`).set('Cookie', admin.cookie).send({ templateId: template.id });

    const sendRes = await request(app.getHttpServer()).post(`/campaigns/${draft.body.campaign.id}/send`).set('Cookie', admin.cookie);
    expect(sendRes.status).toBe(403);

    const prisma = getPrisma(app);
    expect(await prisma.campaignRecipient.count({ where: { campaignId: draft.body.campaign.id } })).toBe(0);
  });

  it('enforces the plan\'s monthly WhatsApp campaign send limit', async () => {
    const admin = await authenticatedMember('COMPANY_ADMIN');
    const plan = await subscribeToPlan(admin.organizationId, admin.companyId, 'professional'); // monthlyWhatsappCampaignSends: 5
    const payload = manualConnectionPayload();
    await request(app.getHttpServer()).post('/whatsapp/connection/manual').set('Cookie', admin.cookie).send(payload);
    fakeMeta.templates = [{ id: 't1', name: 'monthly_template', language: 'en_US', status: 'APPROVED', components: [] }];
    await request(app.getHttpServer()).post('/templates/sync').set('Cookie', admin.cookie);
    const template = (await request(app.getHttpServer()).get('/templates').set('Cookie', admin.cookie)).body.templates[0];
    const { groupId } = await groupWithContacts(admin.cookie, 1);

    // Simulate N already-started campaigns this month directly (a full Nx
    // send-cycle through the API would be redundant with the
    // already-covered send-lifecycle tests) — proves the *count query*
    // itself, which is what this limit actually depends on. The one under
    // test is inserted directly too (not via POST /campaigns/whatsapp),
    // since createDraft enforces this same plan's separate campaignLimit
    // (also 5 on 'professional') and would otherwise reject a 6th campaign
    // before /send is ever reached — scheduleOrSend itself only checks the
    // monthly-count limit, never campaignLimit, so this isolates it.
    const prisma = getPrisma(app);
    for (let i = 0; i < plan.monthlyWhatsappCampaignSends; i += 1) {
      await prisma.campaign.create({
        data: {
          organizationId: admin.organizationId,
          companyId: admin.companyId,
          channel: 'WHATSAPP',
          name: `Already Sent ${i}`,
          groupId,
          status: 'COMPLETED',
          startedAt: new Date(),
          completedAt: new Date(),
        },
      });
    }
    const extraCampaign = await prisma.campaign.create({
      data: {
        organizationId: admin.organizationId,
        companyId: admin.companyId,
        channel: 'WHATSAPP',
        name: 'Over Monthly Limit',
        groupId,
        status: 'DRAFT',
        templateId: template.id,
      },
    });

    const sendRes = await request(app.getHttpServer()).post(`/campaigns/${extraCampaign.id}/send`).set('Cookie', admin.cookie);
    expect(sendRes.status).toBe(403);
  });
});
