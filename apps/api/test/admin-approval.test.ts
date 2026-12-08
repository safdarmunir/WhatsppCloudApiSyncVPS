import { execSync } from 'node:child_process';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { INestApplication } from '@nestjs/common';
import {
  createTestApp,
  getPrisma,
  loginAndGetCookie,
  seedOrgWithUser,
  seedSuperAdminUser,
  selectWorkspace,
  validSignupPayload,
} from './helpers';

async function pendingCustomer(app: INestApplication) {
  const payload = validSignupPayload();
  const signupRes = await request(app.getHttpServer()).post('/auth/signup').send(payload);
  const cookie = (signupRes.headers['set-cookie'] as unknown as string[])[0]!.split(';')[0]!;
  const userId = signupRes.body.userId as string;

  await request(app.getHttpServer()).post('/auth/verify-email/dev').set('Cookie', cookie);
  await request(app.getHttpServer()).post('/plans/select').set('Cookie', cookie).send({ planCode: 'starter' });

  const prisma = getPrisma(app);
  const company = await prisma.company.findFirst({ where: { createdById: userId } });

  return { cookie, userId, company: company! };
}

describe('Admin approval gates every workspace route until approved', () => {
  let app: INestApplication;

  beforeAll(async () => {
    app = await createTestApp();
    execSync('npm run seed:plans --workspace @cloudvision/database', {
      cwd: path.resolve(__dirname, '../../..'),
      stdio: 'pipe',
    });
  }, 60000);

  afterAll(async () => {
    await app.close();
  });

  it('signup atomically creates a default workspace the caller already belongs to as owner', async () => {
    const payload = validSignupPayload();
    const res = await request(app.getHttpServer()).post('/auth/signup').send(payload);
    expect(res.status).toBe(200);

    const cookie = (res.headers['set-cookie'] as unknown as string[])[0]!.split(';')[0]!;
    const meRes = await request(app.getHttpServer()).get('/auth/me').set('Cookie', cookie);
    expect(meRes.body.tenant).not.toBeNull();
    expect(meRes.body.tenant.companyName).toBe(payload.businessName);
    expect(meRes.body.tenant.role).toBe('ORGANIZATION_OWNER');
  });

  it('blocks Team, Contacts, Inbox, Templates, and WhatsApp Integration for a pending-approval workspace', async () => {
    const { cookie } = await pendingCustomer(app);
    const server = app.getHttpServer();

    expect((await request(server).get('/team/members').set('Cookie', cookie)).status).toBe(403);
    expect((await request(server).get('/contacts').set('Cookie', cookie)).status).toBe(403);
    expect((await request(server).get('/inbox/conversations').set('Cookie', cookie)).status).toBe(403);
    expect((await request(server).get('/templates').set('Cookie', cookie)).status).toBe(403);
    expect((await request(server).get('/whatsapp/connection').set('Cookie', cookie)).status).toBe(403);
  });

  it('still allows the pending customer to see their own status, change their plan selection, and log out', async () => {
    const { cookie } = await pendingCustomer(app);
    const server = app.getHttpServer();

    expect((await request(server).get('/onboarding/status').set('Cookie', cookie)).status).toBe(200);
    expect((await request(server).get('/plans').set('Cookie', cookie)).status).toBe(200);
    expect(
      (
        await request(server)
          .post('/plans/select')
          .set('Cookie', cookie)
          .send({ planCode: 'professional' })
      ).status,
    ).toBe(200);
    expect((await request(server).post('/auth/logout').set('Cookie', cookie)).status).toBe(200);
  });

  it('rejects a rejected (not just pending) application the same way', async () => {
    const { cookie, company } = await pendingCustomer(app);
    const prisma = getPrisma(app);
    const superAdmin = await seedSuperAdminUser(prisma);
    const adminCookie = await loginAndGetCookie(app, superAdmin.email);

    const rejectRes = await request(app.getHttpServer())
      .post(`/admin/workspaces/${company.id}/reject`)
      .set('Cookie', adminCookie)
      .send({ reason: 'Duplicate application.' });
    expect(rejectRes.status).toBe(200);

    const res = await request(app.getHttpServer()).get('/team/members').set('Cookie', cookie);
    expect(res.status).toBe(403);
  });

  it('approval unlocks every previously-blocked route', async () => {
    const { cookie, company } = await pendingCustomer(app);
    const prisma = getPrisma(app);
    const superAdmin = await seedSuperAdminUser(prisma);
    const adminCookie = await loginAndGetCookie(app, superAdmin.email);

    await request(app.getHttpServer()).post(`/admin/workspaces/${company.id}/approve`).set('Cookie', adminCookie);

    const server = app.getHttpServer();
    expect((await request(server).get('/team/members').set('Cookie', cookie)).status).toBe(200);
    expect((await request(server).get('/contacts').set('Cookie', cookie)).status).toBe(200);
    expect((await request(server).get('/inbox/conversations').set('Cookie', cookie)).status).toBe(200);
    expect((await request(server).get('/templates').set('Cookie', cookie)).status).toBe(200);
    expect((await request(server).get('/whatsapp/connection').set('Cookie', cookie)).status).toBe(200);

    const status = await request(server).get('/onboarding/status').set('Cookie', cookie);
    expect(status.body.currentStep).toBe('COMPLETED');
    expect(status.body.subscriptionStatus).toBe('ACTIVE');
  });

  it('WhatsApp connection is optional after approval — Team/Contacts/Inbox/Templates all still work with no connection at all', async () => {
    const { cookie, company } = await pendingCustomer(app);
    const prisma = getPrisma(app);
    const superAdmin = await seedSuperAdminUser(prisma);
    const adminCookie = await loginAndGetCookie(app, superAdmin.email);
    await request(app.getHttpServer()).post(`/admin/workspaces/${company.id}/approve`).set('Cookie', adminCookie);

    const server = app.getHttpServer();
    const teamRes = await request(server).get('/team/members').set('Cookie', cookie);
    expect(teamRes.status).toBe(200);

    const contactsRes = await request(server).get('/contacts').set('Cookie', cookie);
    expect(contactsRes.status).toBe(200);
    expect(contactsRes.body.contacts).toEqual([]);

    const templatesRes = await request(server).get('/templates').set('Cookie', cookie);
    expect(templatesRes.status).toBe(200);
    expect(templatesRes.body.templates).toEqual([]);

    const connectionRes = await request(server).get('/whatsapp/connection').set('Cookie', cookie);
    expect(connectionRes.status).toBe(200);
    expect(connectionRes.body.connection).toBeNull();
  });

  it('messaging (sending) APIs reject safely when no WhatsApp connection exists yet, even once approved', async () => {
    const { cookie, company } = await pendingCustomer(app);
    const prisma = getPrisma(app);
    const superAdmin = await seedSuperAdminUser(prisma);
    const adminCookie = await loginAndGetCookie(app, superAdmin.email);
    await request(app.getHttpServer()).post(`/admin/workspaces/${company.id}/approve`).set('Cookie', adminCookie);

    const server = app.getHttpServer();

    const sendTemplateRes = await request(server)
      .post('/templates/send')
      .set('Cookie', cookie)
      .send({ to: '+15551234567', templateName: 'welcome', language: 'en_US' });
    expect([404, 409]).toContain(sendTemplateRes.status);

    const newMessageRes = await request(server)
      .post('/inbox/messages')
      .set('Cookie', cookie)
      .send({ to: '+15551234567', body: 'hello there' });
    expect([404, 409]).toContain(newMessageRes.status);
  });

  it('reviewer@example.com is never blocked by the approval gate, regardless of subscription status', async () => {
    const suffix = Date.now();
    const email = `reviewer-approval-${suffix}@example.com`;
    const password = 'Reviewer-Approval-123!';

    execSync('npm run seed:reviewer --workspace @cloudvision/database', {
      cwd: path.resolve(__dirname, '../../..'),
      env: {
        ...process.env,
        REVIEWER_EMAIL: email,
        REVIEWER_PASSWORD: password,
        REVIEWER_ORGANIZATION_NAME: `Reviewer Approval Org ${suffix}`,
        REVIEWER_COMPANY_NAME: `Reviewer Approval Company ${suffix}`,
      },
      stdio: 'pipe',
    });

    const cookie = await loginAndGetCookie(app, email, password);
    const res = await request(app.getHttpServer()).get('/team/members').set('Cookie', cookie);
    expect(res.status).toBe(200);
  }, 60000);

  it('tenant isolation: an approved workspace never sees another (still-pending) workspace in a team listing', async () => {
    const pending = await pendingCustomer(app);
    const approved = await pendingCustomer(app);
    const prisma = getPrisma(app);
    const superAdmin = await seedSuperAdminUser(prisma);
    const adminCookie = await loginAndGetCookie(app, superAdmin.email);
    await request(app.getHttpServer())
      .post(`/admin/workspaces/${approved.company.id}/approve`)
      .set('Cookie', adminCookie);

    const res = await request(app.getHttpServer()).get('/team/members').set('Cookie', approved.cookie);
    expect(res.status).toBe(200);
    const memberIds = (res.body.members as Array<{ userId: string }>).map((m) => m.userId);
    expect(memberIds).toContain(approved.userId);
    expect(memberIds).not.toContain(pending.userId);
  });
});

describe('Super Admin pending-approval visibility (regression)', () => {
  let app: INestApplication;

  beforeAll(async () => {
    app = await createTestApp();
    execSync('npm run seed:plans --workspace @cloudvision/database', {
      cwd: path.resolve(__dirname, '../../..'),
      stdio: 'pipe',
    });
  }, 60000);

  afterAll(async () => {
    await app.close();
  });

  it('a newly signed-up, pending-approval workspace appears in the default (unfiltered) admin workspace listing — no INNER JOIN excludes it for having no subscription history, no WhatsApp connection, and no messages', async () => {
    const { userId, company } = await pendingCustomer(app);
    const prisma = getPrisma(app);
    const superAdmin = await seedSuperAdminUser(prisma);
    const adminCookie = await loginAndGetCookie(app, superAdmin.email);

    // Sanity: this workspace genuinely has none of the optional relations
    // a naive INNER JOIN could accidentally require.
    const connection = await prisma.whatsAppConnection.findUnique({
      where: { organizationId_companyId: { organizationId: company.organizationId, companyId: company.id } },
    });
    expect(connection).toBeNull();
    const messageCount = await prisma.message.count({ where: { companyId: company.id } });
    expect(messageCount).toBe(0);

    const res = await request(app.getHttpServer())
      .get('/admin/workspaces?page=1&pageSize=100')
      .set('Cookie', adminCookie);
    expect(res.status).toBe(200);
    const row = (res.body.workspaces as Array<{ companyId: string; subscriptionStatus: string | null }>).find(
      (w) => w.companyId === company.id,
    );
    expect(row).toBeDefined();
    expect(row!.subscriptionStatus).toBe('PENDING_APPROVAL');

    // And the caller (a real signed-up customer) genuinely owns this company.
    expect(company.createdById).toBe(userId);
  });

  it('the dedicated Pending Applications endpoint returns the new application with full projection fields', async () => {
    const payload = validSignupPayload();
    const signupRes = await request(app.getHttpServer()).post('/auth/signup').send(payload);
    const cookie = (signupRes.headers['set-cookie'] as unknown as string[])[0]!.split(';')[0]!;
    await request(app.getHttpServer()).post('/auth/verify-email/dev').set('Cookie', cookie);
    await request(app.getHttpServer()).post('/plans/select').set('Cookie', cookie).send({ planCode: 'starter' });

    const prisma = getPrisma(app);
    const superAdmin = await seedSuperAdminUser(prisma);
    const adminCookie = await loginAndGetCookie(app, superAdmin.email);

    const res = await request(app.getHttpServer()).get('/admin/applications').set('Cookie', adminCookie);
    expect(res.status).toBe(200);
    const row = (res.body.applications as Array<Record<string, unknown>>).find(
      (w) => w.ownerEmail === payload.email.toLowerCase(),
    );
    expect(row).toBeDefined();
    expect(row!.ownerName).toBe(payload.fullName);
    expect(row!.workspaceName).toBe(payload.businessName);
    expect(row!.planCode).toBe('starter');
    expect(row!.subscriptionStatus).toBe('PENDING_APPROVAL');
    expect(row!.emailVerified).toBe(true);
    expect(row!.createdAt).toBeDefined();
  });

  it('a SUPER_ADMIN with zero workspace memberships can still see platform-wide pending applications', async () => {
    const { company } = await pendingCustomer(app);
    const prisma = getPrisma(app);
    const superAdmin = await seedSuperAdminUser(prisma);

    const orgMemberships = await prisma.organizationMembership.findMany({ where: { userId: superAdmin.userId } });
    const companyMemberships = await prisma.companyMembership.findMany({ where: { userId: superAdmin.userId } });
    expect(orgMemberships).toHaveLength(0);
    expect(companyMemberships).toHaveLength(0);

    const adminCookie = await loginAndGetCookie(app, superAdmin.email);
    const res = await request(app.getHttpServer()).get('/admin/applications').set('Cookie', adminCookie);
    expect(res.status).toBe(200);
    const found = (res.body.applications as Array<{ companyId: string }>).some((w) => w.companyId === company.id);
    expect(found).toBe(true);
  });

  it('approving a pending application unlocks the customer dashboard immediately', async () => {
    const { cookie, company } = await pendingCustomer(app);
    const prisma = getPrisma(app);
    const superAdmin = await seedSuperAdminUser(prisma);
    const adminCookie = await loginAndGetCookie(app, superAdmin.email);

    const beforeStatus = await request(app.getHttpServer()).get('/onboarding/status').set('Cookie', cookie);
    expect(beforeStatus.body.currentStep).toBe('PENDING_APPROVAL');
    const beforeTeam = await request(app.getHttpServer()).get('/team/members').set('Cookie', cookie);
    expect(beforeTeam.status).toBe(403);

    const approveRes = await request(app.getHttpServer())
      .post(`/admin/workspaces/${company.id}/approve`)
      .set('Cookie', adminCookie);
    expect(approveRes.status).toBe(200);

    const afterStatus = await request(app.getHttpServer()).get('/onboarding/status').set('Cookie', cookie);
    expect(afterStatus.body.currentStep).toBe('COMPLETED');
    expect(afterStatus.body.subscriptionStatus).toBe('ACTIVE');
    const afterTeam = await request(app.getHttpServer()).get('/team/members').set('Cookie', cookie);
    expect(afterTeam.status).toBe(200);

    // No longer shows up as a pending application once approved.
    const applicationsRes = await request(app.getHttpServer())
      .get('/admin/applications')
      .set('Cookie', adminCookie);
    const stillPending = (applicationsRes.body.applications as Array<{ companyId: string }>).some(
      (w) => w.companyId === company.id,
    );
    expect(stillPending).toBe(false);
  });

  it('rejecting an application surfaces the reason in both the admin listing and the customer status page', async () => {
    const { cookie, company } = await pendingCustomer(app);
    const prisma = getPrisma(app);
    const superAdmin = await seedSuperAdminUser(prisma);
    const adminCookie = await loginAndGetCookie(app, superAdmin.email);

    const rejectRes = await request(app.getHttpServer())
      .post(`/admin/workspaces/${company.id}/reject`)
      .set('Cookie', adminCookie)
      .send({ reason: 'Could not verify the business phone number.' });
    expect(rejectRes.status).toBe(200);

    const applicationsRes = await request(app.getHttpServer())
      .get('/admin/applications')
      .set('Cookie', adminCookie);
    const row = (applicationsRes.body.applications as Array<Record<string, unknown>>).find(
      (w) => w.companyId === company.id,
    );
    expect(row).toBeDefined();
    expect(row!.subscriptionStatus).toBe('REJECTED');
    expect(row!.rejectionReason).toBe('Could not verify the business phone number.');

    const statusRes = await request(app.getHttpServer()).get('/onboarding/status').set('Cookie', cookie);
    expect(statusRes.body.subscriptionStatus).toBe('REJECTED');
    expect(statusRes.body.rejectionReason).toBe('Could not verify the business phone number.');
  });

  it('existing active workspaces still appear in the admin listing alongside a new pending application', async () => {
    const prisma = getPrisma(app);
    const activeMember = await seedOrgWithUser(prisma, 'ORGANIZATION_OWNER');
    const activeCookie = await loginAndGetCookie(app, activeMember.email);
    await selectWorkspace(app, activeCookie, activeMember.organizationId, activeMember.companyId);

    const plan = await prisma.plan.findUniqueOrThrow({ where: { code: 'starter' } });
    await prisma.workspaceSubscription.create({
      data: {
        organizationId: activeMember.organizationId,
        companyId: activeMember.companyId,
        planId: plan.id,
        status: 'ACTIVE',
        activatedAt: new Date(),
      },
    });

    const { company: pendingCompany } = await pendingCustomer(app);

    const superAdmin = await seedSuperAdminUser(prisma);
    const adminCookie = await loginAndGetCookie(app, superAdmin.email);
    const res = await request(app.getHttpServer())
      .get('/admin/workspaces?page=1&pageSize=100')
      .set('Cookie', adminCookie);
    expect(res.status).toBe(200);

    const companyIds = (res.body.workspaces as Array<{ companyId: string }>).map((w) => w.companyId);
    expect(companyIds).toContain(activeMember.companyId);
    expect(companyIds).toContain(pendingCompany.id);
  });
});
