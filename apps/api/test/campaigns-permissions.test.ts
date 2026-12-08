import { randomUUID } from 'node:crypto';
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
  seedSuperAdminUser,
  selectWorkspace,
  TEST_PASSWORD,
  type SeededMember,
} from './helpers';

function uniquePkPhone(): string {
  const digits = randomUUID().replace(/\D/g, '').padEnd(9, '4').slice(0, 9);
  return `923${digits}`;
}

async function addCompanyMember(
  app: INestApplication,
  organizationId: string,
  companyId: string,
  role: MembershipRole,
): Promise<{ email: string; cookie: string; membershipId: string }> {
  const prisma = getPrisma(app);
  const suffix = randomUUID();
  const email = `member-${suffix}@example.com`;
  const passwordHash = await hashPassword(TEST_PASSWORD);
  const user = await prisma.user.create({ data: { email, passwordHash, displayName: 'Member User' } });
  const orgMembership = await prisma.organizationMembership.create({
    data: { organizationId, userId: user.id, role, status: 'ACTIVE' },
  });
  const membership = await prisma.companyMembership.create({
    data: { organizationId, companyId, organizationMembershipId: orgMembership.id, userId: user.id, role, status: 'ACTIVE' },
  });
  const cookie = await loginAndGetCookie(app, email);
  const selectRes = await selectWorkspace(app, cookie, organizationId, companyId);
  if (selectRes.status !== 200) {
    throw new Error(`Failed to select workspace: ${selectRes.status} ${JSON.stringify(selectRes.body)}`);
  }
  return { email, cookie, membershipId: membership.id };
}

describe('Campaigns: permissions', () => {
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

  async function groupWithContacts(cookie: string) {
    const groupName = `Permissions Group ${randomUUID()}`;
    const res = await request(app.getHttpServer())
      .post('/contacts/import')
      .set('Cookie', cookie)
      .send({ rows: [{ name: 'A', phone: uniquePkPhone() }], group: { mode: 'new', name: groupName }, dryRun: false });
    return { groupId: res.body.result.groupId as string };
  }

  it('VIEWER can list/view/report campaigns but cannot create, update, or run lifecycle actions', async () => {
    const admin = await authenticatedMember('COMPANY_ADMIN');
    const { groupId } = await groupWithContacts(admin.cookie);
    const draft = await request(app.getHttpServer()).post('/campaigns/whatsapp').set('Cookie', admin.cookie).send({ name: 'Viewer Test', groupId });
    const campaignId = draft.body.campaign.id;

    const viewer = await addCompanyMember(app, admin.organizationId, admin.companyId, 'VIEWER');

    const listRes = await request(app.getHttpServer()).get('/campaigns').set('Cookie', viewer.cookie);
    expect(listRes.status).toBe(200);

    const getRes = await request(app.getHttpServer()).get(`/campaigns/${campaignId}`).set('Cookie', viewer.cookie);
    expect(getRes.status).toBe(200);

    const reportRes = await request(app.getHttpServer()).get(`/campaigns/${campaignId}/report`).set('Cookie', viewer.cookie);
    expect(reportRes.status).toBe(200);

    const createRes = await request(app.getHttpServer()).post('/campaigns/whatsapp').set('Cookie', viewer.cookie).send({ name: 'Blocked', groupId });
    expect(createRes.status).toBe(403);

    const updateRes = await request(app.getHttpServer()).patch(`/campaigns/${campaignId}`).set('Cookie', viewer.cookie).send({ name: 'Renamed' });
    expect(updateRes.status).toBe(403);

    const cancelRes = await request(app.getHttpServer()).post(`/campaigns/${campaignId}/cancel`).set('Cookie', viewer.cookie);
    expect(cancelRes.status).toBe(403);

    const settingsRes = await request(app.getHttpServer()).get('/campaigns/settings').set('Cookie', viewer.cookie);
    expect(settingsRes.status).toBe(403);
  });

  it('a VIEWER explicitly granted CAMPAIGNS_MANAGE via a permission override can create campaigns', async () => {
    const admin = await authenticatedMember('COMPANY_ADMIN');
    const { groupId } = await groupWithContacts(admin.cookie);
    const viewer = await addCompanyMember(app, admin.organizationId, admin.companyId, 'VIEWER');

    const beforeRes = await request(app.getHttpServer()).post('/campaigns/whatsapp').set('Cookie', viewer.cookie).send({ name: 'Before Override', groupId });
    expect(beforeRes.status).toBe(403);

    const prisma = getPrisma(app);
    await prisma.companyMembershipPermission.create({
      data: {
        organizationId: admin.organizationId,
        companyId: admin.companyId,
        membershipId: viewer.membershipId,
        permission: 'campaigns:manage',
        effect: 'ALLOW',
      },
    });

    const afterRes = await request(app.getHttpServer()).post('/campaigns/whatsapp').set('Cookie', viewer.cookie).send({ name: 'After Override', groupId });
    expect(afterRes.status).toBe(201);
  });

  it('COMPANY_ADMIN can create and manage campaigns end to end (create, update, cancel)', async () => {
    const admin = await authenticatedMember('COMPANY_ADMIN');
    const { groupId } = await groupWithContacts(admin.cookie);
    const draft = await request(app.getHttpServer()).post('/campaigns/whatsapp').set('Cookie', admin.cookie).send({ name: 'Admin Managed', groupId });
    expect(draft.status).toBe(201);

    const updateRes = await request(app.getHttpServer()).patch(`/campaigns/${draft.body.campaign.id}`).set('Cookie', admin.cookie).send({ name: 'Renamed By Admin' });
    expect(updateRes.status).toBe(200);
    expect(updateRes.body.campaign.name).toBe('Renamed By Admin');

    const cancelRes = await request(app.getHttpServer()).post(`/campaigns/${draft.body.campaign.id}/cancel`).set('Cookie', admin.cookie);
    expect(cancelRes.status).toBe(200);
  });

  it('reviewer bypass is unaffected by the new campaigns routes — a reviewerBypass user reaches campaigns despite a pending subscription', async () => {
    const admin = await authenticatedMember('COMPANY_ADMIN');
    const prisma = getPrisma(app);
    await prisma.user.update({ where: { id: admin.userId }, data: { reviewerBypass: true } });

    const plan = await prisma.plan.findUniqueOrThrow({ where: { code: 'starter' } });
    await prisma.workspaceSubscription.create({
      data: { organizationId: admin.organizationId, companyId: admin.companyId, planId: plan.id, status: 'PENDING_APPROVAL' },
    });

    const listRes = await request(app.getHttpServer()).get('/campaigns').set('Cookie', admin.cookie);
    expect(listRes.status).toBe(200);
  });

  it('Super Admin can inspect campaign status via /admin/campaigns but the response never includes content, variable values, or recipient destinations', async () => {
    const admin = await authenticatedMember('COMPANY_ADMIN');
    const { groupId } = await groupWithContacts(admin.cookie);
    await request(app.getHttpServer())
      .post('/campaigns/whatsapp')
      .set('Cookie', admin.cookie)
      .send({ name: 'Admin Visible Campaign', groupId });

    const prisma = getPrisma(app);
    const superAdmin = await seedSuperAdminUser(prisma);
    const superAdminCookie = await loginAndGetCookie(app, superAdmin.email);

    // A regular workspace role must never reach the platform-level admin routes.
    const deniedRes = await request(app.getHttpServer()).get('/admin/campaigns').set('Cookie', admin.cookie);
    expect(deniedRes.status).toBe(403);

    const res = await request(app.getHttpServer()).get('/admin/campaigns').set('Cookie', superAdminCookie);
    expect(res.status).toBe(200);
    const row = res.body.campaigns.find((c: { id: string }) => c.workspaceName && true);
    expect(row).toBeDefined();
    expect(Object.keys(row).sort()).toEqual(
      ['channel', 'createdAt', 'failedCount', 'id', 'sentCount', 'status', 'totalRecipients', 'workspaceName'].sort(),
    );
  });
});
