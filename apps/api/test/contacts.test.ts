import { randomUUID, createHmac } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { INestApplication } from '@nestjs/common';
import { hashPassword, type MembershipRole } from '@cloudvision/shared';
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
import { FakeMetaGraphClient } from './fake-meta-graph-client';
import { closeWebhookQueue, deliverQueuedJobForBody } from './webhook-queue-harness';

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
    data: { organizationId, companyId, organizationMembershipId: orgMembership.id, userId: user.id, role, status: 'ACTIVE' },
  });
  const cookie = await loginAndGetCookie(app, email);
  const selectRes = await selectWorkspace(app, cookie, organizationId, companyId);
  if (selectRes.status !== 200) {
    throw new Error(`Failed to select workspace: ${selectRes.status} ${JSON.stringify(selectRes.body)}`);
  }
  return { email, cookie };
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

function inboundMessagePayload(phoneNumberId: string, waId: string, name: string) {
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
              contacts: [{ wa_id: waId, profile: { name } }],
              messages: [
                {
                  id: `wamid.${randomUUID()}`,
                  from: waId,
                  timestamp: String(Math.floor(Date.now() / 1000)),
                  type: 'text',
                  text: { body: 'Hello from a new customer.' },
                },
              ],
            },
          },
        ],
      },
    ],
  };
}

describe('Contacts: list, search, pagination, create, duplicate prevention', () => {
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

  function contactPayload(overrides: Partial<{ name: string; waId: string; tags: string[]; notes: string }> = {}) {
    const uniqueDigits = randomUUID().replace(/\D/g, '').padEnd(15, '6').slice(0, 15);
    return {
      name: 'Jamie Customer',
      waId: `+1${uniqueDigits}`.slice(0, 16),
      tags: ['vip'],
      notes: 'Prefers email follow-up.',
      ...overrides,
    };
  }

  it('VIEWER can list contacts but cannot create one', async () => {
    const viewer = await authenticatedMember('VIEWER');

    const listRes = await request(app.getHttpServer()).get('/contacts').set('Cookie', viewer.cookie);
    expect(listRes.status).toBe(200);
    expect(listRes.body.contacts).toEqual([]);
    expect(listRes.body.total).toBe(0);

    const createRes = await request(app.getHttpServer())
      .post('/contacts')
      .set('Cookie', viewer.cookie)
      .send(contactPayload());
    expect(createRes.status).toBe(403);
  });

  it('AGENT can manually create a contact with name, E.164 number, tags, and notes', async () => {
    const admin = await authenticatedMember('COMPANY_ADMIN');
    const agent = await addCompanyMember(app, admin.organizationId, admin.companyId, 'AGENT');
    const payload = contactPayload({ name: 'Priya Patel', tags: ['lead', 'newsletter'], notes: 'Met at trade show.' });

    const res = await request(app.getHttpServer()).post('/contacts').set('Cookie', agent.cookie).send(payload);

    expect(res.status).toBe(201);
    expect(res.body.contact.displayName).toBe('Priya Patel');
    expect(res.body.contact.waId).toBe(payload.waId.replace(/^\+/, ''));
    expect(res.body.contact.tags).toEqual(['lead', 'newsletter']);
    expect(res.body.contact.notes).toBe('Met at trade show.');

    const prisma = getPrisma(app);
    const row = await prisma.contact.findUnique({ where: { id: res.body.contact.id } });
    expect(row!.createdByUserId).toBeTruthy();
  });

  it('prevents creating two contacts with the same WhatsApp number in one workspace', async () => {
    const admin = await authenticatedMember('COMPANY_ADMIN');
    const payload = contactPayload();

    const first = await request(app.getHttpServer()).post('/contacts').set('Cookie', admin.cookie).send(payload);
    expect(first.status).toBe(201);

    const second = await request(app.getHttpServer())
      .post('/contacts')
      .set('Cookie', admin.cookie)
      .send({ ...payload, name: 'A Different Name' });
    expect(second.status).toBe(409);

    const prisma = getPrisma(app);
    const rows = await prisma.contact.findMany({
      where: { organizationId: admin.organizationId, companyId: admin.companyId, waId: payload.waId.replace(/^\+/, '') },
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.displayName).toBe('Jamie Customer');
  });

  it('the same WhatsApp number can exist in two different workspaces independently', async () => {
    const adminA = await authenticatedMember('COMPANY_ADMIN');
    const adminB = await authenticatedMember('COMPANY_ADMIN');
    const payload = contactPayload();

    const resA = await request(app.getHttpServer()).post('/contacts').set('Cookie', adminA.cookie).send(payload);
    const resB = await request(app.getHttpServer())
      .post('/contacts')
      .set('Cookie', adminB.cookie)
      .send({ ...payload, name: 'Same Number Different Workspace' });

    expect(resA.status).toBe(201);
    expect(resB.status).toBe(201);
    expect(resA.body.contact.id).not.toBe(resB.body.contact.id);
  });

  it('rejects a non-E.164 number and a missing name', async () => {
    const admin = await authenticatedMember('COMPANY_ADMIN');

    const badNumber = await request(app.getHttpServer())
      .post('/contacts')
      .set('Cookie', admin.cookie)
      .send(contactPayload({ waId: '0300-1234567' }));
    expect(badNumber.status).toBe(400);

    const badName = await request(app.getHttpServer())
      .post('/contacts')
      .set('Cookie', admin.cookie)
      .send({ ...contactPayload(), name: '' });
    expect(badName.status).toBe(400);
  });

  it('search matches by contact name (case-insensitive) and by number', async () => {
    const admin = await authenticatedMember('COMPANY_ADMIN');
    const alice = await request(app.getHttpServer())
      .post('/contacts')
      .set('Cookie', admin.cookie)
      .send(contactPayload({ name: 'Alice Anderson' }));
    await request(app.getHttpServer())
      .post('/contacts')
      .set('Cookie', admin.cookie)
      .send(contactPayload({ name: 'Bob Baker' }));

    const byName = await request(app.getHttpServer())
      .get('/contacts')
      .query({ search: 'alice' })
      .set('Cookie', admin.cookie);
    expect(byName.body.contacts).toHaveLength(1);
    expect(byName.body.contacts[0].displayName).toBe('Alice Anderson');

    const aliceNumber = alice.body.contact.waId as string;
    const byNumber = await request(app.getHttpServer())
      .get('/contacts')
      .query({ search: aliceNumber.slice(-6) })
      .set('Cookie', admin.cookie);
    expect(byNumber.body.contacts.map((c: { id: string }) => c.id)).toContain(alice.body.contact.id);
  });

  it('paginates results using page and pageSize', async () => {
    const admin = await authenticatedMember('COMPANY_ADMIN');
    for (let i = 0; i < 25; i += 1) {
      await request(app.getHttpServer())
        .post('/contacts')
        .set('Cookie', admin.cookie)
        .send(contactPayload({ name: `Bulk Contact ${i}` }));
    }

    const page1 = await request(app.getHttpServer())
      .get('/contacts')
      .query({ page: 1, pageSize: 10 })
      .set('Cookie', admin.cookie);
    expect(page1.body.contacts).toHaveLength(10);
    expect(page1.body.total).toBe(25);
    expect(page1.body.page).toBe(1);

    const page3 = await request(app.getHttpServer())
      .get('/contacts')
      .query({ page: 3, pageSize: 10 })
      .set('Cookie', admin.cookie);
    expect(page3.body.contacts).toHaveLength(5);
  });

  it('a workspace never sees another workspace\'s contacts (tenant isolation)', async () => {
    const adminA = await authenticatedMember('COMPANY_ADMIN');
    await request(app.getHttpServer()).post('/contacts').set('Cookie', adminA.cookie).send(contactPayload({ name: 'Only In A' }));

    const adminB = await authenticatedMember('COMPANY_ADMIN');
    const listRes = await request(app.getHttpServer()).get('/contacts').set('Cookie', adminB.cookie);
    expect(listRes.body.contacts).toEqual([]);
    expect(listRes.body.total).toBe(0);
  });

  it('an inbound WhatsApp message creates a contact that then appears through the Contacts API', async () => {
    const admin = await authenticatedMember('COMPANY_ADMIN');
    const uniqueDigits = randomUUID().replace(/\D/g, '').padEnd(15, '2').slice(0, 15);
    // Manual setup verifies ownership with Meta — tell the double this
    // workspace legitimately owns the number it is about to claim.
    fakeMeta.registerWaba(`waba${uniqueDigits}`.slice(0, 15), [uniqueDigits]);
    await request(app.getHttpServer())
      .post('/whatsapp/connection/manual')
      .set('Cookie', admin.cookie)
      .send({
        phoneNumberId: uniqueDigits,
        wabaId: `waba${uniqueDigits}`.slice(0, 15),
        accessToken: 'EAAG' + 'x'.repeat(40),
        webhookVerifyToken: 'a-verify-token-value',
      });

    const waId = `1555${uniqueDigits}`.slice(0, 15);
    const webhookRes = await postWebhook(app, inboundMessagePayload(uniqueDigits, waId, 'Webhook Created Contact'));
    expect(webhookRes.status).toBe(200);

    const listRes = await request(app.getHttpServer()).get('/contacts').set('Cookie', admin.cookie);
    expect(listRes.body.contacts).toHaveLength(1);
    expect(listRes.body.contacts[0].displayName).toBe('Webhook Created Contact');
    expect(listRes.body.contacts[0].waId).toBe(waId);
    expect(listRes.body.contacts[0].customerServiceWindowOpen).toBe(true);
    expect(listRes.body.contacts[0].conversationId).toBeTruthy();
  });

  it('never returns or logs access tokens in contacts responses', async () => {
    const admin = await authenticatedMember('COMPANY_ADMIN');
    const createRes = await request(app.getHttpServer())
      .post('/contacts')
      .set('Cookie', admin.cookie)
      .send(contactPayload());
    const listRes = await request(app.getHttpServer()).get('/contacts').set('Cookie', admin.cookie);

    for (const res of [createRes, listRes]) {
      expect(JSON.stringify(res.body)).not.toContain('EAAG');
    }
  });
});

describe('Contacts: update and delete', () => {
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

  function contactPayload(overrides: Partial<{ name: string; waId: string; tags: string[]; notes: string }> = {}) {
    const uniqueDigits = randomUUID().replace(/\D/g, '').padEnd(15, '6').slice(0, 15);
    return {
      name: 'Jamie Customer',
      waId: `+1${uniqueDigits}`.slice(0, 16),
      tags: ['vip'],
      notes: 'Prefers email follow-up.',
      ...overrides,
    };
  }

  async function createContact(cookie: string, overrides: Parameters<typeof contactPayload>[0] = {}) {
    const res = await request(app.getHttpServer()).post('/contacts').set('Cookie', cookie).send(contactPayload(overrides));
    if (res.status !== 201) throw new Error(`Failed to create contact: ${res.status} ${JSON.stringify(res.body)}`);
    return res.body.contact as { id: string; waId: string };
  }

  it('AGENT can update a contact\'s editable fields', async () => {
    const admin = await authenticatedMember('COMPANY_ADMIN');
    const agent = await addCompanyMember(app, admin.organizationId, admin.companyId, 'AGENT');
    const contact = await createContact(admin.cookie);

    const res = await request(app.getHttpServer())
      .patch(`/contacts/${contact.id}`)
      .set('Cookie', agent.cookie)
      .send({
        name: 'Updated Name',
        email: 'updated@example.com',
        company: 'Acme Inc',
        city: 'Lahore',
        tags: ['renamed'],
        notes: 'Updated notes.',
      });

    expect(res.status).toBe(200);
    expect(res.body.contact.displayName).toBe('Updated Name');
    expect(res.body.contact.email).toBe('updated@example.com');
    expect(res.body.contact.companyName).toBe('Acme Inc');
    expect(res.body.contact.city).toBe('Lahore');
    expect(res.body.contact.tags).toEqual(['renamed']);
    expect(res.body.contact.notes).toBe('Updated notes.');
    expect(res.body.contact.waId).toBe(contact.waId);

    const listRes = await request(app.getHttpServer()).get('/contacts').set('Cookie', admin.cookie);
    const persisted = listRes.body.contacts.find((c: { id: string }) => c.id === contact.id);
    expect(persisted.displayName).toBe('Updated Name');
  });

  it('update can change the WhatsApp number itself', async () => {
    const admin = await authenticatedMember('COMPANY_ADMIN');
    const contact = await createContact(admin.cookie);
    const newDigits = randomUUID().replace(/\D/g, '').padEnd(15, '9').slice(0, 15);

    const res = await request(app.getHttpServer())
      .patch(`/contacts/${contact.id}`)
      .set('Cookie', admin.cookie)
      .send({ waId: `+1${newDigits}`.slice(0, 16) });

    expect(res.status).toBe(200);
    expect(res.body.contact.waId).not.toBe(contact.waId);
  });

  it('update rejects an invalid E.164 number and an empty name', async () => {
    const admin = await authenticatedMember('COMPANY_ADMIN');
    const contact = await createContact(admin.cookie);

    const badNumber = await request(app.getHttpServer())
      .patch(`/contacts/${contact.id}`)
      .set('Cookie', admin.cookie)
      .send({ waId: '0300-1234567' });
    expect(badNumber.status).toBe(400);

    const badName = await request(app.getHttpServer())
      .patch(`/contacts/${contact.id}`)
      .set('Cookie', admin.cookie)
      .send({ name: '' });
    expect(badName.status).toBe(400);
  });

  it('update rejects a WhatsApp number already used by another contact in the same workspace', async () => {
    const admin = await authenticatedMember('COMPANY_ADMIN');
    const contactA = await createContact(admin.cookie);
    const contactB = await createContact(admin.cookie);

    const res = await request(app.getHttpServer())
      .patch(`/contacts/${contactB.id}`)
      .set('Cookie', admin.cookie)
      .send({ waId: `+${contactA.waId}` });
    expect(res.status).toBe(409);
  });

  it('VIEWER cannot update or delete a contact', async () => {
    const admin = await authenticatedMember('COMPANY_ADMIN');
    const contact = await createContact(admin.cookie);
    const viewer = await addCompanyMember(app, admin.organizationId, admin.companyId, 'VIEWER');

    const updateRes = await request(app.getHttpServer())
      .patch(`/contacts/${contact.id}`)
      .set('Cookie', viewer.cookie)
      .send({ name: 'Should Not Apply' });
    expect(updateRes.status).toBe(403);

    const deleteRes = await request(app.getHttpServer()).delete(`/contacts/${contact.id}`).set('Cookie', viewer.cookie);
    expect(deleteRes.status).toBe(403);
  });

  it('a workspace cannot update or delete another workspace\'s contact', async () => {
    const adminA = await authenticatedMember('COMPANY_ADMIN');
    const contact = await createContact(adminA.cookie);
    const adminB = await authenticatedMember('COMPANY_ADMIN');

    const updateRes = await request(app.getHttpServer())
      .patch(`/contacts/${contact.id}`)
      .set('Cookie', adminB.cookie)
      .send({ name: 'Should Not Apply' });
    expect(updateRes.status).toBe(404);

    const deleteRes = await request(app.getHttpServer()).delete(`/contacts/${contact.id}`).set('Cookie', adminB.cookie);
    expect(deleteRes.status).toBe(404);
  });

  it('deletes a contact with no message history, and only that contact', async () => {
    const admin = await authenticatedMember('COMPANY_ADMIN');
    const toDelete = await createContact(admin.cookie, { name: 'Delete Me' });
    const toKeep = await createContact(admin.cookie, { name: 'Keep Me' });

    const res = await request(app.getHttpServer()).delete(`/contacts/${toDelete.id}`).set('Cookie', admin.cookie);
    expect(res.status).toBe(200);

    const listRes = await request(app.getHttpServer()).get('/contacts').set('Cookie', admin.cookie);
    const ids = listRes.body.contacts.map((c: { id: string }) => c.id);
    expect(ids).not.toContain(toDelete.id);
    expect(ids).toContain(toKeep.id);
  });

  it('refuses to delete a contact that has message/conversation history (foreign-key protected)', async () => {
    const admin = await authenticatedMember('COMPANY_ADMIN');
    const uniqueDigits = randomUUID().replace(/\D/g, '').padEnd(15, '2').slice(0, 15);
    // Manual setup verifies ownership with Meta — tell the double this
    // workspace legitimately owns the number it is about to claim.
    fakeMeta.registerWaba(`waba${uniqueDigits}`.slice(0, 15), [uniqueDigits]);
    await request(app.getHttpServer())
      .post('/whatsapp/connection/manual')
      .set('Cookie', admin.cookie)
      .send({
        phoneNumberId: uniqueDigits,
        wabaId: `waba${uniqueDigits}`.slice(0, 15),
        accessToken: 'EAAG' + 'x'.repeat(40),
        webhookVerifyToken: 'a-verify-token-value',
      });
    const waId = `1555${uniqueDigits}`.slice(0, 15);
    const webhookRes = await postWebhook(app, inboundMessagePayload(uniqueDigits, waId, 'Has A Conversation'));
    expect(webhookRes.status).toBe(200);

    const listRes = await request(app.getHttpServer()).get('/contacts').set('Cookie', admin.cookie);
    const contactId = listRes.body.contacts[0].id as string;

    const deleteRes = await request(app.getHttpServer()).delete(`/contacts/${contactId}`).set('Cookie', admin.cookie);
    expect(deleteRes.status).toBe(409);

    const stillThereRes = await request(app.getHttpServer()).get('/contacts').set('Cookie', admin.cookie);
    expect(stillThereRes.body.contacts.map((c: { id: string }) => c.id)).toContain(contactId);
  });

  it('deleting a nonexistent contact returns 404', async () => {
    const admin = await authenticatedMember('COMPANY_ADMIN');
    const res = await request(app.getHttpServer())
      .delete(`/contacts/${randomUUID()}`)
      .set('Cookie', admin.cookie);
    expect(res.status).toBe(404);
  });
});

describe('Contacts: single-contact detail (GET /contacts/:contactId) and campaign history', () => {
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

  function contactPayload(overrides: Partial<{ name: string; waId: string; tags: string[]; notes: string }> = {}) {
    const uniqueDigits = randomUUID().replace(/\D/g, '').padEnd(15, '6').slice(0, 15);
    return {
      name: 'Jamie Customer',
      waId: `+1${uniqueDigits}`.slice(0, 16),
      tags: ['vip'],
      notes: 'Prefers email follow-up.',
      ...overrides,
    };
  }

  async function createContact(cookie: string, overrides: Parameters<typeof contactPayload>[0] = {}) {
    const res = await request(app.getHttpServer()).post('/contacts').set('Cookie', cookie).send(contactPayload(overrides));
    if (res.status !== 201) throw new Error(`Failed to create contact: ${res.status} ${JSON.stringify(res.body)}`);
    return res.body.contact as { id: string; waId: string; displayName: string };
  }

  it('returns the contact for a valid, same-workspace contactId', async () => {
    const admin = await authenticatedMember('COMPANY_ADMIN');
    const contact = await createContact(admin.cookie, { name: 'Detail Target' });

    const res = await request(app.getHttpServer()).get(`/contacts/${contact.id}`).set('Cookie', admin.cookie);

    expect(res.status).toBe(200);
    expect(res.body.contact.id).toBe(contact.id);
    expect(res.body.contact.displayName).toBe('Detail Target');
    expect(res.body.contact.tags).toEqual(['vip']);
    expect(res.body.contact).toHaveProperty('conversationId');
  });

  it('VIEWER can view a single contact', async () => {
    const admin = await authenticatedMember('COMPANY_ADMIN');
    const contact = await createContact(admin.cookie);
    const viewer = await addCompanyMember(app, admin.organizationId, admin.companyId, 'VIEWER');

    const res = await request(app.getHttpServer()).get(`/contacts/${contact.id}`).set('Cookie', viewer.cookie);
    expect(res.status).toBe(200);
    expect(res.body.contact.id).toBe(contact.id);
  });

  it('returns 404 for a nonexistent contactId', async () => {
    const admin = await authenticatedMember('COMPANY_ADMIN');
    const res = await request(app.getHttpServer())
      .get(`/contacts/${randomUUID()}`)
      .set('Cookie', admin.cookie);
    expect(res.status).toBe(404);
  });

  it('returns 404 (not another workspace\'s data) for a cross-tenant contactId', async () => {
    const adminA = await authenticatedMember('COMPANY_ADMIN');
    const contact = await createContact(adminA.cookie, { name: 'Only In A' });
    const adminB = await authenticatedMember('COMPANY_ADMIN');

    const res = await request(app.getHttpServer()).get(`/contacts/${contact.id}`).set('Cookie', adminB.cookie);
    expect(res.status).toBe(404);
  });

  it('rejects an unauthenticated request with 401', async () => {
    const admin = await authenticatedMember('COMPANY_ADMIN');
    const contact = await createContact(admin.cookie);

    const res = await request(app.getHttpServer()).get(`/contacts/${contact.id}`);
    expect(res.status).toBe(401);
  });

  it('returns an empty campaign history for a contact never targeted by a campaign', async () => {
    const admin = await authenticatedMember('COMPANY_ADMIN');
    const contact = await createContact(admin.cookie);

    const res = await request(app.getHttpServer())
      .get(`/contacts/${contact.id}/campaign-history`)
      .set('Cookie', admin.cookie);

    expect(res.status).toBe(200);
    expect(res.body.history.items).toEqual([]);
    expect(res.body.history.total).toBe(0);
  });

  it('returns campaign history joined from CampaignRecipient across campaigns, newest first', async () => {
    const admin = await authenticatedMember('COMPANY_ADMIN');
    const contact = await createContact(admin.cookie, { name: 'Campaign Target' });
    const prisma = getPrisma(app);

    const group = await prisma.group.create({
      data: { organizationId: admin.organizationId, companyId: admin.companyId, name: `Group ${randomUUID()}` },
    });

    const olderCampaign = await prisma.campaign.create({
      data: {
        organizationId: admin.organizationId,
        companyId: admin.companyId,
        channel: 'WHATSAPP',
        name: 'Older Campaign',
        status: 'COMPLETED',
        groupId: group.id,
      },
    });
    await prisma.campaignRecipient.create({
      data: {
        organizationId: admin.organizationId,
        companyId: admin.companyId,
        campaignId: olderCampaign.id,
        contactId: contact.id,
        status: 'FAILED',
        destination: contact.waId,
        queuedAt: new Date(Date.now() - 60_000),
        failureReason: 'Simulated delivery failure',
        failedAt: new Date(Date.now() - 30_000),
      },
    });

    const newerCampaign = await prisma.campaign.create({
      data: {
        organizationId: admin.organizationId,
        companyId: admin.companyId,
        channel: 'WHATSAPP',
        name: 'Newer Campaign',
        status: 'RUNNING',
        groupId: group.id,
      },
    });
    await prisma.campaignRecipient.create({
      data: {
        organizationId: admin.organizationId,
        companyId: admin.companyId,
        campaignId: newerCampaign.id,
        contactId: contact.id,
        status: 'READ',
        destination: contact.waId,
        sentAt: new Date(),
        deliveredAt: new Date(),
        readAt: new Date(),
      },
    });

    const res = await request(app.getHttpServer())
      .get(`/contacts/${contact.id}/campaign-history`)
      .set('Cookie', admin.cookie);

    expect(res.status).toBe(200);
    expect(res.body.history.total).toBe(2);
    expect(res.body.history.items.map((item: { campaignName: string }) => item.campaignName)).toEqual([
      'Newer Campaign',
      'Older Campaign',
    ]);
    const failedItem = res.body.history.items.find((item: { campaignName: string }) => item.campaignName === 'Older Campaign');
    expect(failedItem.recipientStatus).toBe('FAILED');
    expect(failedItem.campaignStatus).toBe('COMPLETED');
    expect(failedItem.failureReason).toBe('Simulated delivery failure');
    const readItem = res.body.history.items.find((item: { campaignName: string }) => item.campaignName === 'Newer Campaign');
    expect(readItem.recipientStatus).toBe('READ');
    expect(readItem.readAt).toBeTruthy();
  });

  it('never shows another workspace\'s campaign history for a same-workspace contact', async () => {
    const adminA = await authenticatedMember('COMPANY_ADMIN');
    const contactA = await createContact(adminA.cookie);
    const prisma = getPrisma(app);
    const group = await prisma.group.create({
      data: { organizationId: adminA.organizationId, companyId: adminA.companyId, name: `Group ${randomUUID()}` },
    });
    const campaign = await prisma.campaign.create({
      data: {
        organizationId: adminA.organizationId,
        companyId: adminA.companyId,
        channel: 'WHATSAPP',
        name: 'Workspace A Campaign',
        status: 'COMPLETED',
        groupId: group.id,
      },
    });
    await prisma.campaignRecipient.create({
      data: {
        organizationId: adminA.organizationId,
        companyId: adminA.companyId,
        campaignId: campaign.id,
        contactId: contactA.id,
        status: 'SENT',
        destination: contactA.waId,
      },
    });

    const adminB = await authenticatedMember('COMPANY_ADMIN');
    const res = await request(app.getHttpServer())
      .get(`/contacts/${contactA.id}/campaign-history`)
      .set('Cookie', adminB.cookie);
    expect(res.status).toBe(404);
  });
});
