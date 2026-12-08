import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { INestApplication } from '@nestjs/common';
import { RateLimitGuard } from '../src/common/rate-limit.guard';
import { createTestApp, getPrisma, loginAndGetCookie, seedOrgWithUser, selectWorkspace, type SeededMember } from './helpers';

function uniquePkPhone(): string {
  const digits = randomUUID().replace(/\D/g, '').padEnd(9, '4').slice(0, 9);
  return `923${digits}`;
}

describe('Groups: create/list/campaign-eligibility', () => {
  let app: INestApplication;

  beforeAll(async () => {
    app = await createTestApp();
  });

  afterAll(async () => {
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

  it('VIEWER can list groups but cannot create one', async () => {
    const viewer = await authenticatedMember('VIEWER');

    const listRes = await request(app.getHttpServer()).get('/groups').set('Cookie', viewer.cookie);
    expect(listRes.status).toBe(200);
    expect(listRes.body.groups).toEqual([]);

    const createRes = await request(app.getHttpServer())
      .post('/groups')
      .set('Cookie', viewer.cookie)
      .send({ name: 'Should Fail' });
    expect(createRes.status).toBe(403);
  });

  it('creates a group and rejects a duplicate name in the same workspace', async () => {
    const admin = await authenticatedMember('COMPANY_ADMIN');
    const name = `VIP Customers ${randomUUID()}`;

    const first = await request(app.getHttpServer()).post('/groups').set('Cookie', admin.cookie).send({ name });
    expect(first.status).toBe(201);
    expect(first.body.group.contactCount).toBe(0);

    const dup = await request(app.getHttpServer()).post('/groups').set('Cookie', admin.cookie).send({ name });
    expect(dup.status).toBe(409);
  });

  it('lists groups with live contact counts', async () => {
    const admin = await authenticatedMember('COMPANY_ADMIN');
    const groupName = `Newsletter ${randomUUID()}`;

    await request(app.getHttpServer())
      .post('/contacts/import')
      .set('Cookie', admin.cookie)
      .send({
        rows: [{ name: 'A', phone: uniquePkPhone() }, { name: 'B', phone: uniquePkPhone() }],
        group: { mode: 'new', name: groupName },
        dryRun: false,
      });

    const listRes = await request(app.getHttpServer()).get('/groups').set('Cookie', admin.cookie);
    expect(listRes.status).toBe(200);
    const group = listRes.body.groups.find((g: { name: string }) => g.name === groupName);
    expect(group).toBeTruthy();
    expect(group.contactCount).toBe(2);
  });

  it('a group never sees another workspace\'s groups (tenant isolation)', async () => {
    const adminA = await authenticatedMember('COMPANY_ADMIN');
    await request(app.getHttpServer())
      .post('/groups')
      .set('Cookie', adminA.cookie)
      .send({ name: `Only In A ${randomUUID()}` });

    const adminB = await authenticatedMember('COMPANY_ADMIN');
    const listRes = await request(app.getHttpServer()).get('/groups').set('Cookie', adminB.cookie);
    expect(listRes.body.groups).toEqual([]);
  });

  it('computes WhatsApp and Email campaign eligibility, excluding opted-out contacts', async () => {
    const admin = await authenticatedMember('COMPANY_ADMIN');
    const groupName = `Campaign Ready ${randomUUID()}`;

    const importRes = await request(app.getHttpServer())
      .post('/contacts/import')
      .set('Cookie', admin.cookie)
      .send({
        rows: [
          { name: 'Has Email', phone: uniquePkPhone(), email: 'has-email@example.com' },
          { name: 'No Email', phone: uniquePkPhone() },
          { name: 'Opted Out Of WhatsApp', phone: uniquePkPhone(), email: 'optedout-wa@example.com' },
        ],
        group: { mode: 'new', name: groupName },
        dryRun: false,
      });
    expect(importRes.body.result.summary.created).toBe(3);
    const groupId = importRes.body.result.groupId as string;

    const prisma = getPrisma(app);
    await prisma.contact.updateMany({
      where: { organizationId: admin.organizationId, displayName: 'Opted Out Of WhatsApp' },
      data: { whatsappOptedOutAt: new Date() },
    });

    const eligibilityRes = await request(app.getHttpServer())
      .get(`/groups/${groupId}/campaign-eligibility`)
      .set('Cookie', admin.cookie);

    expect(eligibilityRes.status).toBe(200);
    const eligibility = eligibilityRes.body.eligibility;
    expect(eligibility.totalContacts).toBe(3);
    // All 3 have valid phones structurally; 1 opted out of WhatsApp -> 2 eligible.
    expect(eligibility.whatsapp).toEqual({ eligible: 2, excluded: 1 });
    // Only 2 of 3 rows had an email at all -> 2 eligible for Email regardless of WhatsApp opt-out.
    expect(eligibility.email).toEqual({ eligible: 2, excluded: 1 });
  });

  it('returns 404 for a campaign-eligibility lookup on a group in another workspace', async () => {
    const adminA = await authenticatedMember('COMPANY_ADMIN');
    const createRes = await request(app.getHttpServer())
      .post('/groups')
      .set('Cookie', adminA.cookie)
      .send({ name: `Cross Tenant ${randomUUID()}` });
    const groupId = createRes.body.group.id;

    const adminB = await authenticatedMember('COMPANY_ADMIN');
    const res = await request(app.getHttpServer())
      .get(`/groups/${groupId}/campaign-eligibility`)
      .set('Cookie', adminB.cookie);
    expect(res.status).toBe(404);
  });
});
