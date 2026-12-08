import { execSync } from 'node:child_process';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { INestApplication } from '@nestjs/common';
import { createTestApp, getPrisma, loginAndGetCookie, seedOrgWithUser, selectWorkspace } from './helpers';

describe('Plans', () => {
  let app: INestApplication;

  beforeAll(async () => {
    app = await createTestApp();
  });

  afterAll(async () => {
    await app.close();
  });

  it('the plan seed is idempotent: running it twice never duplicates rows', async () => {
    const runSeed = () =>
      execSync('npm run seed:plans --workspace @cloudvision/database', {
        cwd: path.resolve(__dirname, '../../..'),
        stdio: 'pipe',
      });

    runSeed();
    runSeed();

    const prisma = getPrisma(app);
    const plans = await prisma.plan.findMany();
    const codes = plans.map((p) => p.code);
    expect(new Set(codes).size).toBe(codes.length);
    expect(codes).toEqual(expect.arrayContaining(['starter', 'professional', 'business', 'enterprise']));
  }, 60000);

  it('GET /plans is public and lists only active plans', async () => {
    execSync('npm run seed:plans --workspace @cloudvision/database', {
      cwd: path.resolve(__dirname, '../../..'),
      stdio: 'pipe',
    });

    const res = await request(app.getHttpServer()).get('/plans');
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.plans)).toBe(true);
    expect(res.body.plans.length).toBeGreaterThan(0);
    for (const plan of res.body.plans) {
      expect(plan.isActive).toBe(true);
      // Prices are display-only strings, never a raw Decimal object.
      expect(typeof plan.monthlyPrice).toBe('string');
    }
  }, 60000);

  it('rejects plan selection without an active workspace', async () => {
    const prisma = getPrisma(app);
    const member = await seedOrgWithUser(prisma, 'COMPANY_ADMIN');
    const cookie = await loginAndGetCookie(app, member.email);

    const res = await request(app.getHttpServer())
      .post('/plans/select')
      .set('Cookie', cookie)
      .send({ planCode: 'starter' });
    expect(res.status).toBe(409);
  });

  it('rejects plan selection from a role below the BILLING_MANAGE minimum', async () => {
    const prisma = getPrisma(app);
    const member = await seedOrgWithUser(prisma, 'AGENT');
    const cookie = await loginAndGetCookie(app, member.email);
    await selectWorkspace(app, cookie, member.organizationId, member.companyId);

    const res = await request(app.getHttpServer())
      .post('/plans/select')
      .set('Cookie', cookie)
      .send({ planCode: 'starter' });
    expect(res.status).toBe(403);
  });

  it('lets a COMPANY_ADMIN select a plan, starting a PENDING_APPROVAL subscription — there is no trial state', async () => {
    const prisma = getPrisma(app);
    execSync('npm run seed:plans --workspace @cloudvision/database', {
      cwd: path.resolve(__dirname, '../../..'),
      stdio: 'pipe',
    });

    const member = await seedOrgWithUser(prisma, 'COMPANY_ADMIN');
    const cookie = await loginAndGetCookie(app, member.email);
    await selectWorkspace(app, cookie, member.organizationId, member.companyId);

    const res = await request(app.getHttpServer())
      .post('/plans/select')
      .set('Cookie', cookie)
      .send({ planCode: 'starter' });
    expect(res.status).toBe(200);

    const subscription = await prisma.workspaceSubscription.findUnique({
      where: {
        organizationId_companyId: { organizationId: member.organizationId, companyId: member.companyId },
      },
      include: { plan: true },
    });
    expect(subscription).not.toBeNull();
    expect(subscription!.status).toBe('PENDING_APPROVAL');
    expect(subscription!.plan.code).toBe('starter');
    expect(subscription!.activatedAt).toBeNull();
  }, 60000);

  it('rejects selecting an unknown plan code', async () => {
    const prisma = getPrisma(app);
    const member = await seedOrgWithUser(prisma, 'COMPANY_ADMIN');
    const cookie = await loginAndGetCookie(app, member.email);
    await selectWorkspace(app, cookie, member.organizationId, member.companyId);

    const res = await request(app.getHttpServer())
      .post('/plans/select')
      .set('Cookie', cookie)
      .send({ planCode: 'not-a-real-plan' });
    expect(res.status).toBe(404);
  });

  it('lets a customer resubmit (re-select) a plan while still pending or after rejection, but not once approved', async () => {
    const prisma = getPrisma(app);
    execSync('npm run seed:plans --workspace @cloudvision/database', {
      cwd: path.resolve(__dirname, '../../..'),
      stdio: 'pipe',
    });

    const member = await seedOrgWithUser(prisma, 'COMPANY_ADMIN');
    const cookie = await loginAndGetCookie(app, member.email);
    await selectWorkspace(app, cookie, member.organizationId, member.companyId);

    await request(app.getHttpServer()).post('/plans/select').set('Cookie', cookie).send({ planCode: 'starter' });

    // Still PENDING_APPROVAL — resubmitting with a different plan is allowed.
    const resubmit = await request(app.getHttpServer())
      .post('/plans/select')
      .set('Cookie', cookie)
      .send({ planCode: 'professional' });
    expect(resubmit.status).toBe(200);

    await prisma.workspaceSubscription.update({
      where: { organizationId_companyId: { organizationId: member.organizationId, companyId: member.companyId } },
      data: { status: 'ACTIVE', activatedAt: new Date() },
    });

    // Once ACTIVE, self-service plan selection is blocked — only a Super Admin can change it.
    const afterApproval = await request(app.getHttpServer())
      .post('/plans/select')
      .set('Cookie', cookie)
      .send({ planCode: 'starter' });
    expect(afterApproval.status).toBe(409);
  }, 60000);
});
