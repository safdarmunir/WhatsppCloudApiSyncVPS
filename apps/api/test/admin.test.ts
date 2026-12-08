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
  validSignupPayload,
} from './helpers';

describe('Super Admin', () => {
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

  it('rejects unauthenticated access to every admin route', async () => {
    const server = app.getHttpServer();
    expect((await request(server).get('/admin/metrics')).status).toBe(401);
    expect((await request(server).get('/admin/workspaces')).status).toBe(401);
  });

  it('rejects a regular, fully-authenticated USER — even an ORGANIZATION_OWNER of their own workspace', async () => {
    const prisma = getPrisma(app);
    const owner = await seedOrgWithUser(prisma, 'ORGANIZATION_OWNER');
    const cookie = await loginAndGetCookie(app, owner.email);

    const res = await request(app.getHttpServer()).get('/admin/metrics').set('Cookie', cookie);
    expect(res.status).toBe(403);
  });

  it('never grants a SUPER_ADMIN automatic workspace/message access', async () => {
    const prisma = getPrisma(app);
    const superAdmin = await seedSuperAdminUser(prisma);

    const membership = await prisma.organizationMembership.findFirst({
      where: { userId: superAdmin.userId },
    });
    expect(membership).toBeNull();
    const companyMembership = await prisma.companyMembership.findFirst({
      where: { userId: superAdmin.userId },
    });
    expect(companyMembership).toBeNull();

    // And a SUPER_ADMIN with no tenant selected still can't touch a
    // tenant-scoped route just by being logged in.
    const cookie = await loginAndGetCookie(app, superAdmin.email);
    const teamRes = await request(app.getHttpServer()).get('/team/members').set('Cookie', cookie);
    expect(teamRes.status).toBe(409);
  });

  it('lets a SUPER_ADMIN read metrics and the workspaces table', async () => {
    const prisma = getPrisma(app);
    const superAdmin = await seedSuperAdminUser(prisma);
    const cookie = await loginAndGetCookie(app, superAdmin.email);

    await seedOrgWithUser(prisma, 'ORGANIZATION_OWNER');

    const metricsRes = await request(app.getHttpServer()).get('/admin/metrics').set('Cookie', cookie);
    expect(metricsRes.status).toBe(200);
    expect(typeof metricsRes.body.totalUsers).toBe('number');
    expect(typeof metricsRes.body.totalWorkspaces).toBe('number');

    const workspacesRes = await request(app.getHttpServer())
      .get('/admin/workspaces?page=1&pageSize=20')
      .set('Cookie', cookie);
    expect(workspacesRes.status).toBe(200);
    expect(Array.isArray(workspacesRes.body.workspaces)).toBe(true);
    // Never leak secrets into the admin projection.
    const json = JSON.stringify(workspacesRes.body);
    expect(json).not.toMatch(/accessToken|passwordHash|verifyToken|webhookVerifyToken/i);
  });

  it('lets a SUPER_ADMIN mark a user email verified, and it advances that workspace onboarding', async () => {
    const payload = validSignupPayload();
    const signupRes = await request(app.getHttpServer()).post('/auth/signup').send(payload);
    const userId = signupRes.body.userId as string;

    const prisma = getPrisma(app);
    const superAdmin = await seedSuperAdminUser(prisma);
    const adminCookie = await loginAndGetCookie(app, superAdmin.email);

    const res = await request(app.getHttpServer())
      .post(`/admin/users/${userId}/verify-email`)
      .set('Cookie', adminCookie);
    expect(res.status).toBe(200);

    const user = await prisma.user.findUnique({ where: { id: userId } });
    expect(user!.emailVerifiedAt).not.toBeNull();

    const company = await prisma.company.findFirst({ where: { createdById: userId } });
    const progress = await prisma.onboardingProgress.findUnique({
      where: { organizationId_companyId: { organizationId: company!.organizationId, companyId: company!.id } },
    });
    expect(progress!.currentStep).toBe('PLAN_SELECTION');

    const audit = await prisma.auditEvent.findFirst({
      where: { action: 'admin.user_email_verified', entityId: userId },
    });
    expect(audit).not.toBeNull();
  });

  it('lets a SUPER_ADMIN approve a pending application, then suspend and reactivate the workspace', async () => {
    const payload = validSignupPayload();
    const signupRes = await request(app.getHttpServer()).post('/auth/signup').send(payload);
    const customerCookie = (signupRes.headers['set-cookie'] as unknown as string[])[0]!.split(';')[0]!;
    const userId = signupRes.body.userId as string;

    await request(app.getHttpServer()).post('/auth/verify-email/dev').set('Cookie', customerCookie);
    await request(app.getHttpServer())
      .post('/plans/select')
      .set('Cookie', customerCookie)
      .send({ planCode: 'starter' });

    const prisma = getPrisma(app);
    const company = await prisma.company.findFirst({ where: { createdById: userId } });
    const superAdmin = await seedSuperAdminUser(prisma);
    const adminCookie = await loginAndGetCookie(app, superAdmin.email);

    const approveRes = await request(app.getHttpServer())
      .post(`/admin/workspaces/${company!.id}/approve`)
      .set('Cookie', adminCookie);
    expect(approveRes.status).toBe(200);

    let subscription = await prisma.workspaceSubscription.findUnique({
      where: { organizationId_companyId: { organizationId: company!.organizationId, companyId: company!.id } },
    });
    expect(subscription!.status).toBe('ACTIVE');
    expect(subscription!.activatedAt).not.toBeNull();
    expect(subscription!.approvedByUserId).toBe(superAdmin.userId);

    // Approval unlocks the dashboard: onboarding is now COMPLETED.
    const progress = await prisma.onboardingProgress.findUnique({
      where: { organizationId_companyId: { organizationId: company!.organizationId, companyId: company!.id } },
    });
    expect(progress!.currentStep).toBe('COMPLETED');

    const suspendRes = await request(app.getHttpServer())
      .post(`/admin/workspaces/${company!.id}/suspend`)
      .set('Cookie', adminCookie);
    expect(suspendRes.status).toBe(200);

    subscription = await prisma.workspaceSubscription.findUnique({
      where: { organizationId_companyId: { organizationId: company!.organizationId, companyId: company!.id } },
    });
    expect(subscription!.status).toBe('SUSPENDED');

    const reactivateRes = await request(app.getHttpServer())
      .post(`/admin/workspaces/${company!.id}/reactivate`)
      .set('Cookie', adminCookie);
    expect(reactivateRes.status).toBe(200);

    subscription = await prisma.workspaceSubscription.findUnique({
      where: { organizationId_companyId: { organizationId: company!.organizationId, companyId: company!.id } },
    });
    expect(subscription!.status).toBe('ACTIVE');

    const auditActions = await prisma.auditEvent.findMany({
      where: {
        organizationId: company!.organizationId,
        companyId: company!.id,
        action: { in: ['admin.workspace_approved', 'admin.workspace_suspended', 'admin.workspace_reactivated'] },
      },
    });
    expect(auditActions).toHaveLength(3);
  });

  it('lets a SUPER_ADMIN reject a pending application with a reason, and the customer sees it', async () => {
    const payload = validSignupPayload();
    const signupRes = await request(app.getHttpServer()).post('/auth/signup').send(payload);
    const customerCookie = (signupRes.headers['set-cookie'] as unknown as string[])[0]!.split(';')[0]!;
    const userId = signupRes.body.userId as string;

    await request(app.getHttpServer()).post('/auth/verify-email/dev').set('Cookie', customerCookie);
    await request(app.getHttpServer())
      .post('/plans/select')
      .set('Cookie', customerCookie)
      .send({ planCode: 'starter' });

    const prisma = getPrisma(app);
    const company = await prisma.company.findFirst({ where: { createdById: userId } });
    const superAdmin = await seedSuperAdminUser(prisma);
    const adminCookie = await loginAndGetCookie(app, superAdmin.email);

    const missingReason = await request(app.getHttpServer())
      .post(`/admin/workspaces/${company!.id}/reject`)
      .set('Cookie', adminCookie)
      .send({});
    expect(missingReason.status).toBe(400);

    const rejectRes = await request(app.getHttpServer())
      .post(`/admin/workspaces/${company!.id}/reject`)
      .set('Cookie', adminCookie)
      .send({ reason: 'Business details could not be verified.' });
    expect(rejectRes.status).toBe(200);

    const subscription = await prisma.workspaceSubscription.findUnique({
      where: { organizationId_companyId: { organizationId: company!.organizationId, companyId: company!.id } },
    });
    expect(subscription!.status).toBe('REJECTED');
    expect(subscription!.rejectionReason).toBe('Business details could not be verified.');

    const status = await request(app.getHttpServer()).get('/onboarding/status').set('Cookie', customerCookie);
    expect(status.body.currentStep).toBe('PENDING_APPROVAL');
    expect(status.body.subscriptionStatus).toBe('REJECTED');
    expect(status.body.rejectionReason).toBe('Business details could not be verified.');

    // An already-ACTIVE workspace cannot be "rejected" — only suspended.
    await request(app.getHttpServer()).post(`/admin/workspaces/${company!.id}/approve`).set('Cookie', adminCookie);
    const rejectAfterApproval = await request(app.getHttpServer())
      .post(`/admin/workspaces/${company!.id}/reject`)
      .set('Cookie', adminCookie)
      .send({ reason: 'Too late.' });
    expect(rejectAfterApproval.status).toBe(409);
  });

  it('lets a SUPER_ADMIN change a workspace plan before approval', async () => {
    const payload = validSignupPayload();
    const signupRes = await request(app.getHttpServer()).post('/auth/signup').send(payload);
    const customerCookie = (signupRes.headers['set-cookie'] as unknown as string[])[0]!.split(';')[0]!;
    const userId = signupRes.body.userId as string;

    await request(app.getHttpServer()).post('/auth/verify-email/dev').set('Cookie', customerCookie);
    await request(app.getHttpServer())
      .post('/plans/select')
      .set('Cookie', customerCookie)
      .send({ planCode: 'starter' });

    const prisma = getPrisma(app);
    const company = await prisma.company.findFirst({ where: { createdById: userId } });
    const superAdmin = await seedSuperAdminUser(prisma);
    const adminCookie = await loginAndGetCookie(app, superAdmin.email);

    const changeRes = await request(app.getHttpServer())
      .post(`/admin/workspaces/${company!.id}/change-plan`)
      .set('Cookie', adminCookie)
      .send({ planCode: 'professional' });
    expect(changeRes.status).toBe(200);

    const subscription = await prisma.workspaceSubscription.findUnique({
      where: { organizationId_companyId: { organizationId: company!.organizationId, companyId: company!.id } },
      include: { plan: true },
    });
    expect(subscription!.plan.code).toBe('professional');
    // Changing the plan does not itself approve the application.
    expect(subscription!.status).toBe('PENDING_APPROVAL');
  });
});
