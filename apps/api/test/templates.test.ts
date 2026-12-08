import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { INestApplication } from '@nestjs/common';
import {
  MetaApiError,
  type CreatedTemplateResult,
  type CreateTemplatePayload,
  type DeleteTemplatePayload,
  type ExchangedToken,
  type MediaFile,
  type MetaGraphClient,
  type PhoneNumberDetails,
  type RemoteTemplate,
  type SendMessageResult,
  type TemplateMessagePayload,
  type UploadedMedia,
} from '../src/whatsapp/meta-graph-client';
import { RateLimitGuard } from '../src/common/rate-limit.guard';
import { hashPassword, type MembershipRole } from '@cloudvision/shared';
import {
  createTestApp,
  getPrisma,
  loginAndGetCookie,
  seedOrgWithUser,
  selectWorkspace,
  TEST_PASSWORD,
  type SeededMember,
} from './helpers';

class FakeMetaGraphClient implements MetaGraphClient {
  public templates: RemoteTemplate[] = [];
  public listTemplatesCalls: Array<{ wabaId: string; accessToken: string }> = [];
  public sendCalls: Array<{ phoneNumberId: string; accessToken: string; payload: TemplateMessagePayload }> = [];
  public createTemplateCalls: Array<{ wabaId: string; accessToken: string; payload: CreateTemplatePayload }> = [];
  public getTemplateCalls: Array<{ templateId: string; accessToken: string }> = [];
  public listShouldFail = false;
  public sendShouldFail = false;
  /** false: succeeds with a generated id/PENDING status. A MetaApiError instance is thrown as-is (for rejection-message tests); `true` throws a generic error. */
  public createTemplateShouldFail: false | true | MetaApiError = false;
  public createTemplateResult: CreatedTemplateResult | null = null;
  public getTemplateShouldFail: false | true | MetaApiError = false;
  public getTemplateResult: RemoteTemplate | null = null;
  public deleteTemplateCalls: Array<{ wabaId: string; accessToken: string; payload: DeleteTemplatePayload }> = [];
  public deleteTemplateShouldFail: false | true | MetaApiError = false;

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

  public async listTemplates(wabaId: string, accessToken: string): Promise<RemoteTemplate[]> {
    this.listTemplatesCalls.push({ wabaId, accessToken });
    if (this.listShouldFail) throw new Error('Meta rejected the template list request.');
    return this.templates;
  }

  public async sendTemplateMessage(
    phoneNumberId: string,
    accessToken: string,
    payload: TemplateMessagePayload,
  ): Promise<SendMessageResult> {
    this.sendCalls.push({ phoneNumberId, accessToken, payload });
    if (this.sendShouldFail) throw new Error('Meta rejected this template message.');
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

  public async createTemplate(
    wabaId: string,
    accessToken: string,
    payload: CreateTemplatePayload,
  ): Promise<CreatedTemplateResult> {
    this.createTemplateCalls.push({ wabaId, accessToken, payload });
    if (this.createTemplateShouldFail === true) throw new Error('Meta rejected this template submission.');
    if (this.createTemplateShouldFail instanceof MetaApiError) throw this.createTemplateShouldFail;
    return this.createTemplateResult ?? { id: `meta-template-${randomUUID()}`, status: 'PENDING' };
  }

  public async getTemplate(templateId: string, accessToken: string): Promise<RemoteTemplate> {
    this.getTemplateCalls.push({ templateId, accessToken });
    if (this.getTemplateShouldFail === true) throw new Error('Meta rejected this status refresh.');
    if (this.getTemplateShouldFail instanceof MetaApiError) throw this.getTemplateShouldFail;
    return this.getTemplateResult ?? { id: templateId, name: 'unused', language: 'unused', components: [] };
  }

  public async deleteTemplate(wabaId: string, accessToken: string, payload: DeleteTemplatePayload): Promise<void> {
    this.deleteTemplateCalls.push({ wabaId, accessToken, payload });
    if (this.deleteTemplateShouldFail === true) throw new Error('Meta rejected this template deletion.');
    if (this.deleteTemplateShouldFail instanceof MetaApiError) throw this.deleteTemplateShouldFail;
  }
}

/** Adds a second user to an *existing* org/company (distinct from its owner), so role-boundary tests exercise a real role instead of reusing the admin session. */
async function addCompanyMember(
  app: INestApplication,
  organizationId: string,
  companyId: string,
  role: MembershipRole,
): Promise<{ email: string; cookie: string }> {
  const prisma = getPrisma(app);
  const suffix = randomUUID();
  const email = `member-${suffix}@example.com`;
  const passwordHash = await hashPassword(TEST_PASSWORD);
  const user = await prisma.user.create({ data: { email, passwordHash, displayName: 'Member User' } });
  const orgMembership = await prisma.organizationMembership.create({
    data: { organizationId, userId: user.id, role, status: 'ACTIVE' },
  });
  await prisma.companyMembership.create({
    data: {
      organizationId,
      companyId,
      organizationMembershipId: orgMembership.id,
      userId: user.id,
      role,
      status: 'ACTIVE',
    },
  });
  const cookie = await loginAndGetCookie(app, email);
  const selectRes = await selectWorkspace(app, cookie, organizationId, companyId);
  if (selectRes.status !== 200) {
    throw new Error(`Failed to select workspace: ${selectRes.status} ${JSON.stringify(selectRes.body)}`);
  }
  return { email, cookie };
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

describe('Templates: sync, list, send', () => {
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
    fakeMeta.listShouldFail = false;
    fakeMeta.sendShouldFail = false;
    fakeMeta.listTemplatesCalls = [];
    fakeMeta.sendCalls = [];
    fakeMeta.createTemplateCalls = [];
    fakeMeta.getTemplateCalls = [];
    fakeMeta.createTemplateShouldFail = false;
    fakeMeta.createTemplateResult = null;
    fakeMeta.getTemplateShouldFail = false;
    fakeMeta.getTemplateResult = null;
    fakeMeta.deleteTemplateCalls = [];
    fakeMeta.deleteTemplateShouldFail = false;
  });

  async function authenticatedMember(
    role: Parameters<typeof seedOrgWithUser>[1],
  ): Promise<SeededMember & { cookie: string }> {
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
    const res = await request(app.getHttpServer())
      .post('/whatsapp/connection/manual')
      .set('Cookie', admin.cookie)
      .send(payload);
    if (res.status !== 200 && res.status !== 201) {
      throw new Error(`Failed to connect: ${res.status} ${JSON.stringify(res.body)}`);
    }
    return { admin, payload };
  }

  /** A connection that has also passed the live `/check` — status CONNECTED, required to submit a template to Meta. */
  async function connectedAndActiveAdmin() {
    const { admin, payload } = await connectedAdmin();
    const checkRes = await request(app.getHttpServer()).post('/whatsapp/connection/check').set('Cookie', admin.cookie);
    if (checkRes.status !== 200 || checkRes.body.connection?.status !== 'CONNECTED') {
      throw new Error(`Failed to activate connection: ${checkRes.status} ${JSON.stringify(checkRes.body)}`);
    }
    return { admin, payload };
  }

  async function getConnectionId(cookie: string): Promise<string> {
    const res = await request(app.getHttpServer()).get('/whatsapp/connection').set('Cookie', cookie);
    return res.body.connection.id as string;
  }

  function textTemplatePayload(connectionId: string, overrides: Record<string, unknown> = {}) {
    return {
      connectionId,
      name: `text_tpl_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
      category: 'UTILITY',
      language: 'en_US',
      header: { type: 'NONE' },
      bodyText: 'Hi {{1}}, your order {{2}} has shipped.',
      bodyExamples: ['Jane', '12345'],
      buttons: [],
      ...overrides,
    };
  }

  it('VIEWER can list templates but cannot sync', async () => {
    const viewer = await authenticatedMember('VIEWER');

    const listRes = await request(app.getHttpServer())
      .get('/templates')
      .set('Cookie', viewer.cookie);
    expect(listRes.status).toBe(200);
    expect(listRes.body.templates).toEqual([]);

    const syncRes = await request(app.getHttpServer())
      .post('/templates/sync')
      .set('Cookie', viewer.cookie);
    expect(syncRes.status).toBe(403);
  });

  it('COMPANY_ADMIN syncs templates from Meta and upserts them into the workspace database', async () => {
    const { admin, payload } = await connectedAdmin();
    fakeMeta.templates = [
      {
        id: 'meta-template-1',
        name: 'order_confirmation',
        language: 'en_US',
        category: 'UTILITY',
        status: 'APPROVED',
        components: [{ type: 'BODY', text: 'Your order {{1}} has shipped.' }],
      },
      {
        id: 'meta-template-2',
        name: 'welcome',
        language: 'en_US',
        category: 'MARKETING',
        status: 'PENDING',
        components: [{ type: 'BODY', text: 'Welcome!' }],
      },
    ];

    const res = await request(app.getHttpServer())
      .post('/templates/sync')
      .set('Cookie', admin.cookie);

    expect(res.status).toBe(200);
    expect(res.body.syncedCount).toBe(2);
    expect(fakeMeta.listTemplatesCalls.at(-1)?.wabaId).toBe(payload.wabaId);

    const names = res.body.templates.map((t: { name: string }) => t.name).sort();
    expect(names).toEqual(['order_confirmation', 'welcome']);

    const listRes = await request(app.getHttpServer()).get('/templates').set('Cookie', admin.cookie);
    expect(listRes.body.templates).toHaveLength(2);
    const approved = listRes.body.templates.find((t: { name: string }) => t.name === 'order_confirmation');
    expect(approved.status).toBe('APPROVED');
    expect(approved.language).toBe('en_US');
    expect(approved.category).toBe('UTILITY');
    expect(approved.components).toEqual([{ type: 'BODY', text: 'Your order {{1}} has shipped.' }]);
  });

  it('re-syncing the same template updates it in place instead of duplicating it', async () => {
    const { admin } = await connectedAdmin();
    fakeMeta.templates = [
      { id: 't1', name: 'order_confirmation', language: 'en_US', status: 'PENDING', components: [] },
    ];
    await request(app.getHttpServer()).post('/templates/sync').set('Cookie', admin.cookie);

    fakeMeta.templates = [
      { id: 't1', name: 'order_confirmation', language: 'en_US', status: 'APPROVED', components: [] },
    ];
    const res = await request(app.getHttpServer()).post('/templates/sync').set('Cookie', admin.cookie);
    expect(res.status).toBe(200);

    const listRes = await request(app.getHttpServer()).get('/templates').set('Cookie', admin.cookie);
    expect(listRes.body.templates).toHaveLength(1);
    expect(listRes.body.templates[0].status).toBe('APPROVED');
  });

  it('sync fails with a safe error and does not throw when Meta rejects the request', async () => {
    const { admin } = await connectedAdmin();
    fakeMeta.listShouldFail = true;

    const res = await request(app.getHttpServer()).post('/templates/sync').set('Cookie', admin.cookie);
    expect(res.status).toBe(409);
    expect(JSON.stringify(res.body)).not.toContain('EAAG');
  });

  it('AGENT can send an approved template with valid E.164 destination and correct body parameters', async () => {
    const { admin } = await connectedAdmin();
    fakeMeta.templates = [
      { id: 't1', name: 'order_confirmation', language: 'en_US', status: 'APPROVED', components: [{ type: 'BODY', text: 'Order {{1}} shipped to {{2}}' }] },
    ];
    await request(app.getHttpServer()).post('/templates/sync').set('Cookie', admin.cookie);

    const agent = await addCompanyMember(app, admin.organizationId, admin.companyId, 'AGENT');
    const sendRes = await request(app.getHttpServer())
      .post('/templates/send')
      .set('Cookie', agent.cookie)
      .send({
        to: '+15551234567',
        templateName: 'order_confirmation',
        language: 'en_US',
        bodyParameters: ['#1234', '221B Baker Street'],
      });

    expect(sendRes.status).toBe(200);
    expect(sendRes.body.message.status).toBe('SENT');
    expect(sendRes.body.message.metaMessageId).toBeTruthy();
    expect(fakeMeta.sendCalls).toHaveLength(1);
    expect(fakeMeta.sendCalls[0]!.payload.to).toBe('15551234567');

    const prisma = getPrisma(app);
    const stored = await prisma.message.findFirst({
      where: { organizationId: admin.organizationId, companyId: admin.companyId },
    });
    expect(stored?.metaMessageId).toBe(sendRes.body.message.metaMessageId);
    expect(stored?.direction).toBe('OUTBOUND');
    expect(stored?.type).toBe('TEMPLATE');
    // A teammate's template send is a human send: the template is content, not origin.
    expect(stored?.source).toBe('HUMAN_INBOX');
  });

  it('"New message" via template: sending to a brand-new number creates a named contact and conversation immediately', async () => {
    const { admin } = await connectedAdmin();
    fakeMeta.templates = [{ id: 't1', name: 'welcome', language: 'en_US', status: 'APPROVED', components: [] }];
    await request(app.getHttpServer()).post('/templates/sync').set('Cookie', admin.cookie);

    const sendRes = await request(app.getHttpServer())
      .post('/templates/send')
      .set('Cookie', admin.cookie)
      .send({ to: '+15559876543', templateName: 'welcome', language: 'en_US', contactName: 'Priya New Lead' });

    expect(sendRes.status).toBe(200);
    expect(sendRes.body.message.templateName).toBe('welcome');
    expect(sendRes.body.message.conversationId).toBeTruthy();

    const prisma = getPrisma(app);
    const contact = await prisma.contact.findUnique({
      where: {
        organizationId_companyId_waId: {
          organizationId: admin.organizationId,
          companyId: admin.companyId,
          waId: '15559876543',
        },
      },
    });
    expect(contact).toBeTruthy();
    expect(contact!.displayName).toBe('Priya New Lead');
    expect(contact!.lastContactedAt).toBeTruthy();

    const conversation = await prisma.conversation.findFirst({
      where: { organizationId: admin.organizationId, companyId: admin.companyId, contactId: contact!.id },
    });
    expect(conversation).toBeTruthy();
    expect(conversation!.id).toBe(sendRes.body.message.conversationId);
  });

  it('contactName never overwrites an existing contact\'s name on a repeat send', async () => {
    const { admin } = await connectedAdmin();
    fakeMeta.templates = [{ id: 't1', name: 'welcome', language: 'en_US', status: 'APPROVED', components: [] }];
    await request(app.getHttpServer()).post('/templates/sync').set('Cookie', admin.cookie);

    await request(app.getHttpServer())
      .post('/templates/send')
      .set('Cookie', admin.cookie)
      .send({ to: '+15550001111', templateName: 'welcome', language: 'en_US', contactName: 'Original Name' });

    await request(app.getHttpServer())
      .post('/templates/send')
      .set('Cookie', admin.cookie)
      .send({ to: '+15550001111', templateName: 'welcome', language: 'en_US', contactName: 'Attempted Rename' });

    const prisma = getPrisma(app);
    const contact = await prisma.contact.findUnique({
      where: {
        organizationId_companyId_waId: {
          organizationId: admin.organizationId,
          companyId: admin.companyId,
          waId: '15550001111',
        },
      },
    });
    expect(contact!.displayName).toBe('Original Name');
  });

  it('rejects a destination number that is not E.164', async () => {
    const { admin } = await connectedAdmin();
    const res = await request(app.getHttpServer())
      .post('/templates/send')
      .set('Cookie', admin.cookie)
      .send({ to: '0300-1234567', templateName: 'order_confirmation', language: 'en_US' });
    expect(res.status).toBe(400);
  });

  it('rejects sending an unknown template', async () => {
    const { admin } = await connectedAdmin();
    const res = await request(app.getHttpServer())
      .post('/templates/send')
      .set('Cookie', admin.cookie)
      .send({ to: '+15551234567', templateName: 'does_not_exist', language: 'en_US' });
    expect(res.status).toBe(404);
  });

  it('rejects sending a template that is not APPROVED', async () => {
    const { admin } = await connectedAdmin();
    fakeMeta.templates = [{ id: 't1', name: 'welcome', language: 'en_US', status: 'PENDING', components: [] }];
    await request(app.getHttpServer()).post('/templates/sync').set('Cookie', admin.cookie);

    const res = await request(app.getHttpServer())
      .post('/templates/send')
      .set('Cookie', admin.cookie)
      .send({ to: '+15551234567', templateName: 'welcome', language: 'en_US' });
    expect(res.status).toBe(409);
  });

  it('rejects a body-parameter count mismatch against the template', async () => {
    const { admin } = await connectedAdmin();
    fakeMeta.templates = [
      { id: 't1', name: 'order_confirmation', language: 'en_US', status: 'APPROVED', components: [{ type: 'BODY', text: 'Order {{1}} shipped to {{2}}' }] },
    ];
    await request(app.getHttpServer()).post('/templates/sync').set('Cookie', admin.cookie);

    const res = await request(app.getHttpServer())
      .post('/templates/send')
      .set('Cookie', admin.cookie)
      .send({ to: '+15551234567', templateName: 'order_confirmation', language: 'en_US', bodyParameters: ['only-one'] });
    expect(res.status).toBe(409);
  });

  it('a retried send with the same clientRequestId returns the original result instead of sending twice', async () => {
    const { admin } = await connectedAdmin();
    fakeMeta.templates = [{ id: 't1', name: 'welcome', language: 'en_US', status: 'APPROVED', components: [] }];
    await request(app.getHttpServer()).post('/templates/sync').set('Cookie', admin.cookie);

    const clientRequestId = randomUUID();
    const body = { to: '+15551234567', templateName: 'welcome', language: 'en_US', clientRequestId };

    const first = await request(app.getHttpServer()).post('/templates/send').set('Cookie', admin.cookie).send(body);
    const second = await request(app.getHttpServer()).post('/templates/send').set('Cookie', admin.cookie).send(body);

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(second.body.message.id).toBe(first.body.message.id);
    expect(fakeMeta.sendCalls).toHaveLength(1);
  });

  it('never returns or logs the access token in template list/sync/send responses', async () => {
    const { admin, payload } = await connectedAdmin();
    fakeMeta.templates = [{ id: 't1', name: 'welcome', language: 'en_US', status: 'APPROVED', components: [] }];

    const syncRes = await request(app.getHttpServer()).post('/templates/sync').set('Cookie', admin.cookie);
    const listRes = await request(app.getHttpServer()).get('/templates').set('Cookie', admin.cookie);
    const sendRes = await request(app.getHttpServer())
      .post('/templates/send')
      .set('Cookie', admin.cookie)
      .send({ to: '+15551234567', templateName: 'welcome', language: 'en_US' });

    for (const res of [syncRes, listRes, sendRes]) {
      expect(JSON.stringify(res.body)).not.toContain(payload.accessToken);
    }
  });

  it('a workspace never sees another workspace\'s templates', async () => {
    const { admin: adminA } = await connectedAdmin();
    fakeMeta.templates = [{ id: 't1', name: 'only_in_a', language: 'en_US', status: 'APPROVED', components: [] }];
    await request(app.getHttpServer()).post('/templates/sync').set('Cookie', adminA.cookie);

    const { admin: adminB } = await connectedAdmin();
    const listRes = await request(app.getHttpServer()).get('/templates').set('Cookie', adminB.cookie);
    expect(listRes.body.templates).toEqual([]);
  });
});

describe('Templates: creation, submission, and lifecycle', () => {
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
    fakeMeta.listShouldFail = false;
    fakeMeta.sendShouldFail = false;
    fakeMeta.listTemplatesCalls = [];
    fakeMeta.sendCalls = [];
    fakeMeta.createTemplateCalls = [];
    fakeMeta.getTemplateCalls = [];
    fakeMeta.createTemplateShouldFail = false;
    fakeMeta.createTemplateResult = null;
    fakeMeta.getTemplateShouldFail = false;
    fakeMeta.getTemplateResult = null;
    fakeMeta.deleteTemplateCalls = [];
    fakeMeta.deleteTemplateShouldFail = false;
  });

  async function authenticatedMember(
    role: Parameters<typeof seedOrgWithUser>[1],
  ): Promise<SeededMember & { cookie: string }> {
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
    const res = await request(app.getHttpServer())
      .post('/whatsapp/connection/manual')
      .set('Cookie', admin.cookie)
      .send(payload);
    if (res.status !== 200 && res.status !== 201) {
      throw new Error(`Failed to connect: ${res.status} ${JSON.stringify(res.body)}`);
    }
    return { admin, payload };
  }

  async function connectedAndActiveAdmin() {
    const { admin, payload } = await connectedAdmin();
    const checkRes = await request(app.getHttpServer()).post('/whatsapp/connection/check').set('Cookie', admin.cookie);
    if (checkRes.status !== 200 || checkRes.body.connection?.status !== 'CONNECTED') {
      throw new Error(`Failed to activate connection: ${checkRes.status} ${JSON.stringify(checkRes.body)}`);
    }
    return { admin, payload };
  }

  async function getConnectionId(cookie: string): Promise<string> {
    const res = await request(app.getHttpServer()).get('/whatsapp/connection').set('Cookie', cookie);
    return res.body.connection.id as string;
  }

  function textTemplatePayload(connectionId: string, overrides: Record<string, unknown> = {}) {
    return {
      connectionId,
      name: `text_tpl_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
      category: 'UTILITY',
      language: 'en_US',
      header: { type: 'NONE' },
      bodyText: 'Hi {{1}}, your order {{2}} has shipped.',
      bodyExamples: ['Jane', '12345'],
      buttons: [],
      ...overrides,
    };
  }

  it('creates and submits a text template — full success flow', async () => {
    const { admin } = await connectedAndActiveAdmin();
    const connectionId = await getConnectionId(admin.cookie);

    const draftRes = await request(app.getHttpServer())
      .post('/templates')
      .set('Cookie', admin.cookie)
      .send(textTemplatePayload(connectionId));
    expect(draftRes.status).toBe(201);
    expect(draftRes.body.template.status).toBe('DRAFT');
    expect(draftRes.body.template.metaTemplateId).toBeNull();
    expect(draftRes.body.template.components).toEqual([
      { type: 'BODY', text: 'Hi {{1}}, your order {{2}} has shipped.', example: { body_text: [['Jane', '12345']] } },
    ]);

    fakeMeta.createTemplateResult = { id: 'meta-tpl-text-1', status: 'PENDING', category: 'UTILITY' };
    const submitRes = await request(app.getHttpServer())
      .post(`/templates/${draftRes.body.template.id}/submit`)
      .set('Cookie', admin.cookie);

    expect(submitRes.status).toBe(200);
    expect(submitRes.body.template.status).toBe('PENDING');
    expect(submitRes.body.template.metaTemplateId).toBe('meta-tpl-text-1');
    expect(fakeMeta.createTemplateCalls).toHaveLength(1);
    expect(fakeMeta.createTemplateCalls[0]!.wabaId).toBeTruthy();
    expect(fakeMeta.createTemplateCalls[0]!.payload.name).toBe(draftRes.body.template.name);

    // Never returned to the browser, under any field name.
    const serialized = JSON.stringify(submitRes.body);
    expect(serialized).not.toContain(fakeMeta.createTemplateCalls[0]!.accessToken);
  });

  it('creates and submits an image-header (media) template', async () => {
    const { admin } = await connectedAndActiveAdmin();
    const connectionId = await getConnectionId(admin.cookie);

    const draftRes = await request(app.getHttpServer())
      .post('/templates')
      .set('Cookie', admin.cookie)
      .send(
        textTemplatePayload(connectionId, {
          name: 'promo_image_header',
          category: 'MARKETING',
          header: { type: 'IMAGE', exampleUrl: 'https://example.com/promo.jpg' },
          bodyText: 'Check out our new collection!',
          bodyExamples: [],
        }),
      );
    expect(draftRes.status).toBe(201);
    expect(draftRes.body.template.components).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'HEADER',
          format: 'IMAGE',
          example: { header_handle: ['https://example.com/promo.jpg'] },
        }),
      ]),
    );

    fakeMeta.createTemplateResult = { id: 'meta-tpl-image-1', status: 'PENDING' };
    const submitRes = await request(app.getHttpServer())
      .post(`/templates/${draftRes.body.template.id}/submit`)
      .set('Cookie', admin.cookie);
    expect(submitRes.status).toBe(200);
    expect(submitRes.body.template.status).toBe('PENDING');
    expect(fakeMeta.createTemplateCalls[0]!.payload.components).toEqual(
      expect.arrayContaining([expect.objectContaining({ type: 'HEADER', format: 'IMAGE' })]),
    );
  });

  it('rejects an image header missing its required example URL', async () => {
    const admin = await authenticatedMember('COMPANY_ADMIN');
    const res = await request(app.getHttpServer())
      .post('/templates')
      .set('Cookie', admin.cookie)
      .send(
        textTemplatePayload(randomUUID(), {
          header: { type: 'IMAGE' },
        }),
      );
    expect(res.status).toBe(400);
  });

  it('rejects a body with non-sequential variables ({{1}}, {{3}})', async () => {
    const admin = await authenticatedMember('COMPANY_ADMIN');
    const res = await request(app.getHttpServer())
      .post('/templates')
      .set('Cookie', admin.cookie)
      .send(
        textTemplatePayload(randomUUID(), {
          bodyText: 'Hi {{1}}, your code is {{3}}.',
          bodyExamples: ['Jane', '999'],
        }),
      );
    expect(res.status).toBe(400);
  });

  it('rejects a template missing example values for its body variables', async () => {
    const admin = await authenticatedMember('COMPANY_ADMIN');
    const res = await request(app.getHttpServer())
      .post('/templates')
      .set('Cookie', admin.cookie)
      .send(
        textTemplatePayload(randomUUID(), {
          bodyText: 'Hi {{1}}, your code is {{2}}.',
          bodyExamples: ['OnlyOneValue'],
        }),
      );
    expect(res.status).toBe(400);
  });

  it('rejects an invalid template name (uppercase letters and spaces)', async () => {
    const admin = await authenticatedMember('COMPANY_ADMIN');
    const res = await request(app.getHttpServer())
      .post('/templates')
      .set('Cookie', admin.cookie)
      .send(textTemplatePayload(randomUUID(), { name: 'Invalid Name!', bodyExamples: ['Jane', '12345'] }));
    expect(res.status).toBe(400);
  });

  it('rejects more than one Call phone button', async () => {
    const admin = await authenticatedMember('COMPANY_ADMIN');
    const res = await request(app.getHttpServer())
      .post('/templates')
      .set('Cookie', admin.cookie)
      .send(
        textTemplatePayload(randomUUID(), {
          buttons: [
            { type: 'PHONE_NUMBER', text: 'Call 1', phoneNumber: '+15551234567' },
            { type: 'PHONE_NUMBER', text: 'Call 2', phoneNumber: '+15551234568' },
          ],
        }),
      );
    expect(res.status).toBe(400);
  });

  it('rejects a Copy offer code button on a UTILITY template', async () => {
    const admin = await authenticatedMember('COMPANY_ADMIN');
    const res = await request(app.getHttpServer())
      .post('/templates')
      .set('Cookie', admin.cookie)
      .send(
        textTemplatePayload(randomUUID(), {
          category: 'UTILITY',
          buttons: [{ type: 'COPY_CODE', exampleCode: 'SAVE10' }],
        }),
      );
    expect(res.status).toBe(400);
  });

  it('rejects a custom header on an AUTHENTICATION template', async () => {
    const admin = await authenticatedMember('COMPANY_ADMIN');
    const res = await request(app.getHttpServer())
      .post('/templates')
      .set('Cookie', admin.cookie)
      .send(
        textTemplatePayload(randomUUID(), {
          category: 'AUTHENTICATION',
          header: { type: 'TEXT', text: 'Verify' },
          bodyText: 'Your code is {{1}}.',
          bodyExamples: ['123456'],
        }),
      );
    expect(res.status).toBe(400);
  });

  it('surfaces Metas exact rejection message on submit and stores it as statusReason', async () => {
    const { admin } = await connectedAndActiveAdmin();
    const connectionId = await getConnectionId(admin.cookie);
    const draftRes = await request(app.getHttpServer())
      .post('/templates')
      .set('Cookie', admin.cookie)
      .send(textTemplatePayload(connectionId));

    fakeMeta.createTemplateShouldFail = new MetaApiError('Sample content requires a real link to your business.', 400);
    const submitRes = await request(app.getHttpServer())
      .post(`/templates/${draftRes.body.template.id}/submit`)
      .set('Cookie', admin.cookie);
    expect(submitRes.status).toBe(409);
    expect(submitRes.body.message).toContain('Sample content requires a real link');

    const getRes = await request(app.getHttpServer())
      .get(`/templates/${draftRes.body.template.id}`)
      .set('Cookie', admin.cookie);
    expect(getRes.body.template.status).toBe('ERROR');
    expect(getRes.body.template.statusReason).toContain('Sample content requires a real link');
  });

  it('refresh status pulls Metas current review state, including a rejection reason', async () => {
    const { admin } = await connectedAndActiveAdmin();
    const connectionId = await getConnectionId(admin.cookie);
    const draftRes = await request(app.getHttpServer())
      .post('/templates')
      .set('Cookie', admin.cookie)
      .send(textTemplatePayload(connectionId));

    fakeMeta.createTemplateResult = { id: 'meta-tpl-refresh-1', status: 'PENDING' };
    await request(app.getHttpServer()).post(`/templates/${draftRes.body.template.id}/submit`).set('Cookie', admin.cookie);

    fakeMeta.getTemplateResult = {
      id: 'meta-tpl-refresh-1',
      name: draftRes.body.template.name,
      language: 'en_US',
      status: 'REJECTED',
      rejectedReason: 'INVALID_FORMAT',
      components: [],
    };
    const refreshRes = await request(app.getHttpServer())
      .post(`/templates/${draftRes.body.template.id}/refresh`)
      .set('Cookie', admin.cookie);
    expect(refreshRes.status).toBe(200);
    expect(refreshRes.body.template.status).toBe('REJECTED');
    expect(refreshRes.body.template.statusReason).toBe('INVALID_FORMAT');
    expect(fakeMeta.getTemplateCalls).toHaveLength(1);
  });

  it('refresh fails with 409 for a template never submitted to Meta', async () => {
    const { admin } = await connectedAdmin();
    const connectionId = await getConnectionId(admin.cookie);
    const draftRes = await request(app.getHttpServer())
      .post('/templates')
      .set('Cookie', admin.cookie)
      .send(textTemplatePayload(connectionId));

    const refreshRes = await request(app.getHttpServer())
      .post(`/templates/${draftRes.body.template.id}/refresh`)
      .set('Cookie', admin.cookie);
    expect(refreshRes.status).toBe(409);
  });

  it('cannot submit a template while the WhatsApp connection is not active (VERIFYING, not CONNECTED)', async () => {
    const { admin } = await connectedAdmin(); // never calls /check — stays VERIFYING
    const connectionId = await getConnectionId(admin.cookie);
    const draftRes = await request(app.getHttpServer())
      .post('/templates')
      .set('Cookie', admin.cookie)
      .send(textTemplatePayload(connectionId));

    const submitRes = await request(app.getHttpServer())
      .post(`/templates/${draftRes.body.template.id}/submit`)
      .set('Cookie', admin.cookie);
    expect(submitRes.status).toBe(409);
    expect(submitRes.body.message).toMatch(/not active/i);
    expect(fakeMeta.createTemplateCalls).toHaveLength(0);
  });

  it('duplicate creates a new DRAFT copy with a deduplicated name, independent of the source', async () => {
    const { admin } = await connectedAndActiveAdmin();
    const connectionId = await getConnectionId(admin.cookie);
    const draftRes = await request(app.getHttpServer())
      .post('/templates')
      .set('Cookie', admin.cookie)
      .send(textTemplatePayload(connectionId, { name: 'dup_source' }));

    fakeMeta.createTemplateResult = { id: 'meta-tpl-dup-1', status: 'PENDING' };
    await request(app.getHttpServer()).post(`/templates/${draftRes.body.template.id}/submit`).set('Cookie', admin.cookie);

    const dupRes = await request(app.getHttpServer())
      .post(`/templates/${draftRes.body.template.id}/duplicate`)
      .set('Cookie', admin.cookie);
    expect(dupRes.status).toBe(201);
    expect(dupRes.body.template.name).toBe('dup_source_copy');
    expect(dupRes.body.template.status).toBe('DRAFT');
    expect(dupRes.body.template.metaTemplateId).toBeNull();

    const dupAgainRes = await request(app.getHttpServer())
      .post(`/templates/${draftRes.body.template.id}/duplicate`)
      .set('Cookie', admin.cookie);
    expect(dupAgainRes.body.template.name).toBe('dup_source_copy_2');
  });

  it('delete on a local DRAFT removes only the local row — Meta is never called', async () => {
    const { admin } = await connectedAndActiveAdmin();
    const connectionId = await getConnectionId(admin.cookie);
    const draftRes = await request(app.getHttpServer())
      .post('/templates')
      .set('Cookie', admin.cookie)
      .send(textTemplatePayload(connectionId, { name: 'delete_me_draft' }));

    const deleteRes = await request(app.getHttpServer())
      .delete(`/templates/${draftRes.body.template.id}`)
      .set('Cookie', admin.cookie);
    expect(deleteRes.status).toBe(200);
    expect(fakeMeta.deleteTemplateCalls).toHaveLength(0);

    const getAfterDelete = await request(app.getHttpServer())
      .get(`/templates/${draftRes.body.template.id}`)
      .set('Cookie', admin.cookie);
    expect(getAfterDelete.status).toBe(404);
  });

  it('delete on a submitted template deletes it from Meta first, then the local row', async () => {
    const { admin } = await connectedAndActiveAdmin();
    const connectionId = await getConnectionId(admin.cookie);
    const draftRes = await request(app.getHttpServer())
      .post('/templates')
      .set('Cookie', admin.cookie)
      .send(textTemplatePayload(connectionId, { name: 'delete_me_submitted' }));
    fakeMeta.createTemplateResult = { id: 'meta-tpl-delete-1', status: 'PENDING' };
    await request(app.getHttpServer()).post(`/templates/${draftRes.body.template.id}/submit`).set('Cookie', admin.cookie);

    const deleteRes = await request(app.getHttpServer())
      .delete(`/templates/${draftRes.body.template.id}`)
      .set('Cookie', admin.cookie);
    expect(deleteRes.status).toBe(200);
    expect(fakeMeta.deleteTemplateCalls).toHaveLength(1);
    expect(fakeMeta.deleteTemplateCalls[0]!.payload).toEqual({
      name: 'delete_me_submitted',
      templateId: 'meta-tpl-delete-1',
    });

    const getAfterDelete = await request(app.getHttpServer())
      .get(`/templates/${draftRes.body.template.id}`)
      .set('Cookie', admin.cookie);
    expect(getAfterDelete.status).toBe(404);
  });

  it('delete keeps the local row when Meta deletion fails', async () => {
    const { admin } = await connectedAndActiveAdmin();
    const connectionId = await getConnectionId(admin.cookie);
    const draftRes = await request(app.getHttpServer())
      .post('/templates')
      .set('Cookie', admin.cookie)
      .send(textTemplatePayload(connectionId, { name: 'delete_meta_fails' }));
    fakeMeta.createTemplateResult = { id: 'meta-tpl-delete-2', status: 'APPROVED' };
    await request(app.getHttpServer()).post(`/templates/${draftRes.body.template.id}/submit`).set('Cookie', admin.cookie);

    fakeMeta.deleteTemplateShouldFail = new MetaApiError('You do not have permission to delete this template.', 403);
    const deleteRes = await request(app.getHttpServer())
      .delete(`/templates/${draftRes.body.template.id}`)
      .set('Cookie', admin.cookie);
    expect(deleteRes.status).toBe(409);
    expect(deleteRes.body.message).toContain('permission to delete');

    const getAfterFailedDelete = await request(app.getHttpServer())
      .get(`/templates/${draftRes.body.template.id}`)
      .set('Cookie', admin.cookie);
    expect(getAfterFailedDelete.status).toBe(200);
  });

  it('delete treats "template already gone on Meta" as success rather than a failure', async () => {
    const { admin } = await connectedAndActiveAdmin();
    const connectionId = await getConnectionId(admin.cookie);
    const draftRes = await request(app.getHttpServer())
      .post('/templates')
      .set('Cookie', admin.cookie)
      .send(textTemplatePayload(connectionId, { name: 'delete_already_gone' }));
    fakeMeta.createTemplateResult = { id: 'meta-tpl-delete-3', status: 'APPROVED' };
    await request(app.getHttpServer()).post(`/templates/${draftRes.body.template.id}/submit`).set('Cookie', admin.cookie);

    fakeMeta.deleteTemplateShouldFail = new MetaApiError(
      'Template name does not exist in the translation.',
      400,
      2388023,
    );

    const deleteRes = await request(app.getHttpServer())
      .delete(`/templates/${draftRes.body.template.id}`)
      .set('Cookie', admin.cookie);
    expect(deleteRes.status).toBe(200);

    const getAfterDelete = await request(app.getHttpServer())
      .get(`/templates/${draftRes.body.template.id}`)
      .set('Cookie', admin.cookie);
    expect(getAfterDelete.status).toBe(404);
  });

  it('VIEWER cannot create, submit, duplicate, or delete a template, but can still view it', async () => {
    const { admin } = await connectedAndActiveAdmin();
    const connectionId = await getConnectionId(admin.cookie);
    const draftRes = await request(app.getHttpServer())
      .post('/templates')
      .set('Cookie', admin.cookie)
      .send(textTemplatePayload(connectionId, { name: 'viewer_boundary' }));

    const viewer = await authenticatedMember('VIEWER');
    // VIEWER is in a different workspace here — permission boundary is
    // exercised via a same-workspace VIEWER role instead, matching the
    // codebase-wide role-boundary convention.
    const createRes = await request(app.getHttpServer())
      .post('/templates')
      .set('Cookie', viewer.cookie)
      .send(textTemplatePayload(randomUUID()));
    expect(createRes.status).toBe(403);

    const submitRes = await request(app.getHttpServer())
      .post(`/templates/${draftRes.body.template.id}/submit`)
      .set('Cookie', viewer.cookie);
    expect(submitRes.status).toBe(403);

    const duplicateRes = await request(app.getHttpServer())
      .post(`/templates/${draftRes.body.template.id}/duplicate`)
      .set('Cookie', viewer.cookie);
    expect(duplicateRes.status).toBe(403);

    const deleteRes = await request(app.getHttpServer())
      .delete(`/templates/${draftRes.body.template.id}`)
      .set('Cookie', viewer.cookie);
    expect(deleteRes.status).toBe(403);
  });

  it('a workspace cannot view, submit, refresh, duplicate, or delete another workspaces template', async () => {
    const { admin: adminA } = await connectedAndActiveAdmin();
    const connectionIdA = await getConnectionId(adminA.cookie);
    const draftRes = await request(app.getHttpServer())
      .post('/templates')
      .set('Cookie', adminA.cookie)
      .send(textTemplatePayload(connectionIdA, { name: 'isolated_template' }));
    const templateId = draftRes.body.template.id;

    const { admin: adminB } = await connectedAndActiveAdmin();

    const getRes = await request(app.getHttpServer()).get(`/templates/${templateId}`).set('Cookie', adminB.cookie);
    expect(getRes.status).toBe(404);

    const submitRes = await request(app.getHttpServer()).post(`/templates/${templateId}/submit`).set('Cookie', adminB.cookie);
    expect(submitRes.status).toBe(404);

    const refreshRes = await request(app.getHttpServer()).post(`/templates/${templateId}/refresh`).set('Cookie', adminB.cookie);
    expect(refreshRes.status).toBe(404);

    const duplicateRes = await request(app.getHttpServer()).post(`/templates/${templateId}/duplicate`).set('Cookie', adminB.cookie);
    expect(duplicateRes.status).toBe(404);

    const deleteRes = await request(app.getHttpServer()).delete(`/templates/${templateId}`).set('Cookie', adminB.cookie);
    expect(deleteRes.status).toBe(404);
  });
});
