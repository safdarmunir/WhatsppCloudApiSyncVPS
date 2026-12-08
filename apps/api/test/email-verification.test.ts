import { execSync } from 'node:child_process';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { INestApplication } from '@nestjs/common';
import {
  createTestApp,
  getPrisma,
  loginAndGetCookie,
  seedSuperAdminUser,
  validSignupPayload,
} from './helpers';
import { resetEnvCacheForTests } from '../src/env';

describe('Production email verification (manual mode)', () => {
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

  it('manual mode (the default) lets a signup reach plan selection and PENDING_APPROVAL without ever verifying email', async () => {
    const payload = validSignupPayload();
    const signupRes = await request(app.getHttpServer()).post('/auth/signup').send(payload);
    expect(signupRes.status).toBe(200);
    const cookie = (signupRes.headers['set-cookie'] as unknown as string[])[0]!.split(';')[0]!;

    // Deliberately never call /auth/verify-email/dev.
    const beforePlan = await request(app.getHttpServer())
      .get('/onboarding/status')
      .set('Cookie', cookie);
    expect(beforePlan.body.currentStep).toBe('PLAN_SELECTION');
    expect(beforePlan.body.emailVerified).toBe(false);

    const selectRes = await request(app.getHttpServer())
      .post('/plans/select')
      .set('Cookie', cookie)
      .send({ planCode: 'starter' });
    expect(selectRes.status).toBe(200);

    const afterPlan = await request(app.getHttpServer())
      .get('/onboarding/status')
      .set('Cookie', cookie);
    expect(afterPlan.body.currentStep).toBe('PENDING_APPROVAL');
    expect(afterPlan.body.subscriptionStatus).toBe('PENDING_APPROVAL');
    // Still genuinely unverified — manual mode only skips the *gate*, it
    // never fabricates emailVerifiedAt.
    expect(afterPlan.body.emailVerified).toBe(false);

    const user = await getPrisma(app).user.findUnique({ where: { id: signupRes.body.userId } });
    expect(user!.emailVerifiedAt).toBeNull();
  });

  it('a pending, never-verified customer stays blocked from every dashboard-adjacent route', async () => {
    const payload = validSignupPayload();
    const signupRes = await request(app.getHttpServer()).post('/auth/signup').send(payload);
    const cookie = (signupRes.headers['set-cookie'] as unknown as string[])[0]!.split(';')[0]!;
    await request(app.getHttpServer())
      .post('/plans/select')
      .set('Cookie', cookie)
      .send({ planCode: 'starter' });

    const server = app.getHttpServer();
    expect((await request(server).get('/team/members').set('Cookie', cookie)).status).toBe(403);
    expect((await request(server).get('/contacts').set('Cookie', cookie)).status).toBe(403);
    expect((await request(server).get('/inbox/conversations').set('Cookie', cookie)).status).toBe(
      403,
    );
    expect((await request(server).get('/templates').set('Cookie', cookie)).status).toBe(403);
    expect((await request(server).get('/whatsapp/connection').set('Cookie', cookie)).status).toBe(
      403,
    );
  });

  it('Super Admin explicit verify + approve unlocks the dashboard', async () => {
    const payload = validSignupPayload();
    const signupRes = await request(app.getHttpServer()).post('/auth/signup').send(payload);
    const userId = signupRes.body.userId as string;
    const cookie = (signupRes.headers['set-cookie'] as unknown as string[])[0]!.split(';')[0]!;
    await request(app.getHttpServer())
      .post('/plans/select')
      .set('Cookie', cookie)
      .send({ planCode: 'starter' });

    const prisma = getPrisma(app);
    const company = await prisma.company.findFirstOrThrow({ where: { createdById: userId } });
    const superAdmin = await seedSuperAdminUser(prisma);
    const adminCookie = await loginAndGetCookie(app, superAdmin.email);

    const verifyRes = await request(app.getHttpServer())
      .post(`/admin/users/${userId}/verify-email`)
      .set('Cookie', adminCookie);
    expect(verifyRes.status).toBe(200);

    const approveRes = await request(app.getHttpServer())
      .post(`/admin/workspaces/${company.id}/approve`)
      .set('Cookie', adminCookie);
    expect(approveRes.status).toBe(200);

    const status = await request(app.getHttpServer())
      .get('/onboarding/status')
      .set('Cookie', cookie);
    expect(status.body.currentStep).toBe('COMPLETED');
    expect(status.body.emailVerified).toBe(true);

    const teamRes = await request(app.getHttpServer()).get('/team/members').set('Cookie', cookie);
    expect(teamRes.status).toBe(200);
  });

  it('approving alone (no separate verify action) atomically verifies the owner and unlocks the dashboard', async () => {
    const payload = validSignupPayload();
    const signupRes = await request(app.getHttpServer()).post('/auth/signup').send(payload);
    const userId = signupRes.body.userId as string;
    const cookie = (signupRes.headers['set-cookie'] as unknown as string[])[0]!.split(';')[0]!;
    await request(app.getHttpServer())
      .post('/plans/select')
      .set('Cookie', cookie)
      .send({ planCode: 'starter' });

    const prisma = getPrisma(app);
    const company = await prisma.company.findFirstOrThrow({ where: { createdById: userId } });
    const superAdmin = await seedSuperAdminUser(prisma);
    const adminCookie = await loginAndGetCookie(app, superAdmin.email);

    const userBefore = await prisma.user.findUnique({ where: { id: userId } });
    expect(userBefore!.emailVerifiedAt).toBeNull();

    // Approve directly — no prior /admin/users/:id/verify-email call.
    const approveRes = await request(app.getHttpServer())
      .post(`/admin/workspaces/${company.id}/approve`)
      .set('Cookie', adminCookie);
    expect(approveRes.status).toBe(200);

    const userAfter = await prisma.user.findUnique({ where: { id: userId } });
    expect(userAfter!.emailVerifiedAt).not.toBeNull();

    const status = await request(app.getHttpServer())
      .get('/onboarding/status')
      .set('Cookie', cookie);
    expect(status.body.currentStep).toBe('COMPLETED');
    expect(status.body.emailVerified).toBe(true);

    const teamRes = await request(app.getHttpServer()).get('/team/members').set('Cookie', cookie);
    expect(teamRes.status).toBe(200);
  });

  it('the dev-only verify-email endpoint is unconditionally disabled in production, and restored afterward', async () => {
    const payload = validSignupPayload();
    const signupRes = await request(app.getHttpServer()).post('/auth/signup').send(payload);
    const cookie = (signupRes.headers['set-cookie'] as unknown as string[])[0]!.split(';')[0]!;

    // Sanity: works in the test ("development-like") environment.
    const devOk = await request(app.getHttpServer())
      .post('/auth/verify-email/dev')
      .set('Cookie', cookie);
    expect(devOk.status).toBe(200);

    // NODE_ENV=production turns on several *unrelated* env validations (see
    // env.ts's superRefine). A developer .env legitimately sets the local
    // values each of them rejects, so without neutralising them all
    // loadEnv() throws and the route answers 500 instead of the 404 this
    // test is actually about. Every one is restored in `finally`.
    const productionSafeOverrides: Record<string, string> = {
      NODE_ENV: 'production',
      CREDENTIAL_ENCRYPTION_PROVIDER: 'env-key',
      META_GRAPH_MOCK: 'false',
      AI_LOCAL_MOCK: 'false',
      // Production refuses the placeholder payee number; this test is about
      // the dev route being absent, not about billing configuration.
      MANUAL_PAYMENT_NUMBER: process.env.MANUAL_PAYMENT_NUMBER || '03001234567',
      OUTBOUND_WEBHOOKS_ALLOW_PRIVATE_DESTINATIONS: 'false',
      WEB_ORIGIN: 'https://app.example.com',
      PUBLIC_API_URL: 'https://api.example.com',
      META_APP_SECRET: process.env.META_APP_SECRET || 'test-meta-app-secret',
      META_WEBHOOK_VERIFY_TOKEN:
        process.env.META_WEBHOOK_VERIFY_TOKEN || 'test-webhook-verify-token',
      INTERNAL_WORKER_SECRET:
        (process.env.INTERNAL_WORKER_SECRET ?? '').length >= 32
          ? process.env.INTERNAL_WORKER_SECRET!
          : 'x'.repeat(48),
      CREDENTIAL_ENCRYPTION_KEY:
        process.env.CREDENTIAL_ENCRYPTION_KEY || Buffer.alloc(32, 7).toString('base64'),
    };
    const originals = Object.fromEntries(
      Object.keys(productionSafeOverrides).map((key) => [key, process.env[key]]),
    );

    try {
      Object.assign(process.env, productionSafeOverrides);
      resetEnvCacheForTests();

      const prodRes = await request(app.getHttpServer())
        .post('/auth/verify-email/dev')
        .set('Cookie', cookie);
      expect(prodRes.status).toBe(404);
    } finally {
      for (const [key, value] of Object.entries(originals)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      resetEnvCacheForTests();
    }

    // Confirm the environment really was restored for every test after this one.
    const devAgain = await request(app.getHttpServer())
      .post('/auth/verify-email/dev')
      .set('Cookie', cookie);
    expect(devAgain.status).toBe(200);
  });

  it('reviewer@example.com is unaffected: still bypassed and already verified, regardless of EMAIL_VERIFICATION_MODE', async () => {
    const suffix = randomUUID();
    const email = `reviewer-email-verify-${suffix}@example.com`;
    const password = 'Reviewer-Email-Verify-123!';

    execSync('npm run seed:reviewer --workspace @cloudvision/database', {
      cwd: path.resolve(__dirname, '../../..'),
      env: {
        ...process.env,
        REVIEWER_EMAIL: email,
        REVIEWER_PASSWORD: password,
        REVIEWER_ORGANIZATION_NAME: `Reviewer Email Verify Org ${suffix}`,
        REVIEWER_COMPANY_NAME: `Reviewer Email Verify Company ${suffix}`,
      },
      stdio: 'pipe',
    });

    const prisma = getPrisma(app);
    const reviewer = await prisma.user.findUniqueOrThrow({ where: { email } });
    expect(reviewer.emailVerifiedAt).not.toBeNull();
    expect(reviewer.reviewerBypass).toBe(true);

    const cookie = await loginAndGetCookie(app, email, password);
    const status = await request(app.getHttpServer())
      .get('/onboarding/status')
      .set('Cookie', cookie);
    expect(status.body.bypassed).toBe(true);
    expect(status.body.currentStep).toBe('COMPLETED');

    const teamRes = await request(app.getHttpServer()).get('/team/members').set('Cookie', cookie);
    expect(teamRes.status).toBe(200);
  }, 60000);
});
