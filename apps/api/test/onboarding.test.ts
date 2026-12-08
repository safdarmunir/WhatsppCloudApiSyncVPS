import { execSync } from 'node:child_process';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { INestApplication } from '@nestjs/common';
import { createTestApp, getPrisma, loginAndGetCookie, seedSuperAdminUser, validSignupPayload } from './helpers';
import { resetEnvCacheForTests } from '../src/env';

async function signupAndGetCookie(app: INestApplication) {
  const payload = validSignupPayload();
  const res = await request(app.getHttpServer()).post('/auth/signup').send(payload);
  const cookie = (res.headers['set-cookie'] as unknown as string[])[0]!.split(';')[0]!;
  return { cookie, payload };
}

describe('Onboarding progress', () => {
  let app: INestApplication;

  beforeAll(async () => {
    app = await createTestApp();
    // Selecting a plan mid-flow requires the plan catalog to exist.
    execSync('npm run seed:plans --workspace @cloudvision/database', {
      cwd: path.resolve(__dirname, '../../..'),
      stdio: 'pipe',
    });
  }, 60000);

  afterAll(async () => {
    await app.close();
  });

  it('starts a fresh signup at PLAN_SELECTION under the default EMAIL_VERIFICATION_MODE=manual — the email gate never blocks — and resumes there on a later request', async () => {
    const { cookie } = await signupAndGetCookie(app);

    const res1 = await request(app.getHttpServer()).get('/onboarding/status').set('Cookie', cookie);
    expect(res1.status).toBe(200);
    expect(res1.body.currentStep).toBe('PLAN_SELECTION');
    expect(res1.body.bypassed).toBe(false);
    // Genuinely unverified — manual mode skips the *gate*, it never
    // fabricates emailVerifiedAt (see email-verification.test.ts for the
    // full production-safety regression suite).
    expect(res1.body.emailVerified).toBe(false);

    // A second, independent request resumes at exactly the same step —
    // nothing about calling GET /onboarding/status advances it.
    const res2 = await request(app.getHttpServer()).get('/onboarding/status').set('Cookie', cookie);
    expect(res2.body.currentStep).toBe('PLAN_SELECTION');
  });

  it('EMAIL_VERIFICATION_MODE=smtp still gates on real verification — a genuinely unverified account stays on EMAIL_VERIFICATION until verified', async () => {
    const { cookie } = await signupAndGetCookie(app);

    const originalMode = process.env.EMAIL_VERIFICATION_MODE;
    try {
      process.env.EMAIL_VERIFICATION_MODE = 'smtp';
      resetEnvCacheForTests();

      const before = await request(app.getHttpServer()).get('/onboarding/status').set('Cookie', cookie);
      expect(before.body.currentStep).toBe('EMAIL_VERIFICATION');

      await request(app.getHttpServer()).post('/auth/verify-email/dev').set('Cookie', cookie);

      const after = await request(app.getHttpServer()).get('/onboarding/status').set('Cookie', cookie);
      expect(after.body.currentStep).toBe('PLAN_SELECTION');
      expect(after.body.emailVerified).toBe(true);
    } finally {
      // EMAIL_VERIFICATION_MODE is never set by test/setup-env.ts (it has a
      // schema default), so `originalMode` is usually `undefined` here —
      // assigning `undefined` to a process.env property coerces it to the
      // literal string "undefined" rather than deleting it, which would
      // then fail z.enum(['manual','smtp']) validation on every subsequent
      // loadEnv() call in this file. Delete instead of assigning when there
      // was nothing to restore.
      if (originalMode === undefined) {
        delete process.env.EMAIL_VERIFICATION_MODE;
      } else {
        process.env.EMAIL_VERIFICATION_MODE = originalMode;
      }
      resetEnvCacheForTests();
    }
  });

  it('there is no client-controlled way to jump straight to a later step — no self-service approval endpoint exists', async () => {
    const { cookie } = await signupAndGetCookie(app);
    await request(app.getHttpServer()).post('/auth/verify-email/dev').set('Cookie', cookie);
    await request(app.getHttpServer()).post('/plans/select').set('Cookie', cookie).send({ planCode: 'starter' });

    // The customer is now PENDING_APPROVAL. There is no endpoint a
    // fully-authenticated customer can call to approve their own
    // application — only a SUPER_ADMIN action can do that (see
    // admin-approval.test.ts). Hitting the admin approve route as a plain
    // customer is rejected the same way any other admin route would be.
    const res = await request(app.getHttpServer())
      .post('/admin/workspaces/does-not-matter/approve')
      .set('Cookie', cookie);
    expect(res.status).toBe(403);

    const status = await request(app.getHttpServer()).get('/onboarding/status').set('Cookie', cookie);
    expect(status.body.currentStep).toBe('PENDING_APPROVAL');
  });

  it('verifying email in manual mode still records the real timestamp, even though it was not required to reach PLAN_SELECTION', async () => {
    const { cookie } = await signupAndGetCookie(app);

    const verifyRes = await request(app.getHttpServer())
      .post('/auth/verify-email/dev')
      .set('Cookie', cookie);
    expect(verifyRes.status).toBe(200);
    expect(verifyRes.body.emailVerifiedAt).not.toBeNull();

    const status = await request(app.getHttpServer()).get('/onboarding/status').set('Cookie', cookie);
    expect(status.body.currentStep).toBe('PLAN_SELECTION');
    expect(status.body.emailVerified).toBe(true);
  });

  it('advances PLAN_SELECTION -> PENDING_APPROVAL only after a plan is selected, and never further on its own', async () => {
    const { cookie } = await signupAndGetCookie(app);
    await request(app.getHttpServer()).post('/auth/verify-email/dev').set('Cookie', cookie);

    const before = await request(app.getHttpServer()).get('/onboarding/status').set('Cookie', cookie);
    expect(before.body.currentStep).toBe('PLAN_SELECTION');

    const selectRes = await request(app.getHttpServer())
      .post('/plans/select')
      .set('Cookie', cookie)
      .send({ planCode: 'starter' });
    expect(selectRes.status).toBe(200);

    const after = await request(app.getHttpServer()).get('/onboarding/status').set('Cookie', cookie);
    expect(after.body.currentStep).toBe('PENDING_APPROVAL');
    expect(after.body.subscriptionStatus).toBe('PENDING_APPROVAL');
    expect(after.body.planCode).toBe('starter');

    // Nothing about waiting or re-checking status ever advances it further
    // on its own — only a SUPER_ADMIN approve action can.
    const again = await request(app.getHttpServer()).get('/onboarding/status').set('Cookie', cookie);
    expect(again.body.currentStep).toBe('PENDING_APPROVAL');
  });

  it('a suspended workspace is reported as suspended even mid-onboarding', async () => {
    const prisma = getPrisma(app);
    const { cookie } = await signupAndGetCookie(app);
    await request(app.getHttpServer()).post('/auth/verify-email/dev').set('Cookie', cookie);
    await request(app.getHttpServer()).post('/plans/select').set('Cookie', cookie).send({ planCode: 'starter' });

    const meRes = await request(app.getHttpServer()).get('/auth/me').set('Cookie', cookie);
    const { organizationId, companyId } = meRes.body.tenant;

    await prisma.workspaceSubscription.update({
      where: { organizationId_companyId: { organizationId, companyId } },
      data: { status: 'SUSPENDED', suspendedAt: new Date() },
    });

    const status = await request(app.getHttpServer()).get('/onboarding/status').set('Cookie', cookie);
    expect(status.body.suspended).toBe(true);
  });

  it('reviewer@example.com-style accounts are bypassed regardless of real onboarding facts', async () => {
    const suffix = randomUUID();
    const email = `reviewer-onboarding-${suffix}@example.com`;
    const password = 'Reviewer-Onboarding-123!';

    execSync('npm run seed:reviewer --workspace @cloudvision/database', {
      cwd: path.resolve(__dirname, '../../..'),
      env: {
        ...process.env,
        REVIEWER_EMAIL: email,
        REVIEWER_PASSWORD: password,
        REVIEWER_ORGANIZATION_NAME: `Reviewer Onboarding Org ${suffix}`,
        REVIEWER_COMPANY_NAME: `Reviewer Onboarding Company ${suffix}`,
      },
      stdio: 'pipe',
    });

    const cookie = await loginAndGetCookie(app, email, password);
    const status = await request(app.getHttpServer()).get('/onboarding/status').set('Cookie', cookie);
    expect(status.status).toBe(200);
    expect(status.body.bypassed).toBe(true);
    expect(status.body.currentStep).toBe('COMPLETED');
  }, 60000);

  it('a platform-only account with no workspace gets a safe "nothing to onboard" status', async () => {
    const prisma = getPrisma(app);
    const superAdmin = await seedSuperAdminUser(prisma);
    const cookie = await loginAndGetCookie(app, superAdmin.email);

    const status = await request(app.getHttpServer()).get('/onboarding/status').set('Cookie', cookie);
    expect(status.status).toBe(200);
    expect(status.body.bypassed).toBe(true);
    expect(status.body.currentStep).toBe('COMPLETED');
  });
});
