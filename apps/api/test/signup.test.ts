import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { INestApplication } from '@nestjs/common';
import { createTestApp, getPrisma, validSignupPayload } from './helpers';

describe('Public signup', () => {
  let app: INestApplication;

  beforeAll(async () => {
    app = await createTestApp();
  });

  afterAll(async () => {
    await app.close();
  });

  it('rejects a signup with mismatched passwords', async () => {
    const payload = validSignupPayload({ confirmPassword: 'Something-Else-123!' });
    const res = await request(app.getHttpServer()).post('/auth/signup').send(payload);
    expect(res.status).toBe(400);
  });

  it('rejects a signup missing required fields', async () => {
    const res = await request(app.getHttpServer())
      .post('/auth/signup')
      .send({ email: 'incomplete@example.com', password: 'password123', confirmPassword: 'password123' });
    expect(res.status).toBe(400);
  });

  it('rejects a signup with a too-short password', async () => {
    const payload = validSignupPayload({ password: 'short', confirmPassword: 'short' });
    const res = await request(app.getHttpServer()).post('/auth/signup').send(payload);
    expect(res.status).toBe(400);
  });

  it('creates a User + Organization + Company + Owner membership atomically, and logs the caller in', async () => {
    const prisma = getPrisma(app);
    const payload = validSignupPayload();

    const res = await request(app.getHttpServer()).post('/auth/signup').send(payload);
    expect(res.status).toBe(200);
    expect(res.body.userId).toBeDefined();

    const setCookie = res.headers['set-cookie'];
    const cookieHeader = Array.isArray(setCookie) ? setCookie[0] : setCookie;
    expect(cookieHeader).toBeDefined();
    expect(cookieHeader).toMatch(/HttpOnly/i);

    const user = await prisma.user.findUnique({ where: { id: res.body.userId } });
    expect(user).not.toBeNull();
    expect(user!.email).toBe(payload.email.toLowerCase());
    expect(user!.platformRole).toBe('USER');
    expect(user!.emailVerifiedAt).toBeNull();

    const membership = await prisma.organizationMembership.findFirst({
      where: { userId: res.body.userId },
    });
    expect(membership).not.toBeNull();
    expect(membership!.role).toBe('ORGANIZATION_OWNER');

    const company = await prisma.company.findFirst({ where: { createdById: res.body.userId } });
    expect(company).not.toBeNull();
    // The signup form's mobile number is what lands on Company.businessPhone.
    expect(company!.businessPhone).toBe(payload.mobileNumber);
    expect(company!.country).toBe(payload.country);

    const companyMembership = await prisma.companyMembership.findFirst({
      where: { companyId: company!.id, userId: res.body.userId },
    });
    expect(companyMembership).not.toBeNull();
    expect(companyMembership!.role).toBe('ORGANIZATION_OWNER');

    // /auth/me works immediately with the returned session cookie, and
    // already has this brand-new workspace selected.
    const meRes = await request(app.getHttpServer()).get('/auth/me').set('Cookie', cookieHeader!.split(';')[0]!);
    expect(meRes.status).toBe(200);
    expect(meRes.body.tenant.companyId).toBe(company!.id);
  });

  it('rejects a duplicate email without leaving a partial account behind', async () => {
    const prisma = getPrisma(app);
    const payload = validSignupPayload();

    const first = await request(app.getHttpServer()).post('/auth/signup').send(payload);
    expect(first.status).toBe(200);

    const second = await request(app.getHttpServer())
      .post('/auth/signup')
      .send(validSignupPayload({ email: payload.email }));
    expect(second.status).toBe(409);

    // Still exactly one user with this email, and it still owns exactly one company.
    const users = await prisma.user.findMany({ where: { email: payload.email.toLowerCase() } });
    expect(users).toHaveLength(1);
    const companies = await prisma.company.findMany({ where: { createdById: users[0]!.id } });
    expect(companies).toHaveLength(1);
  });

  it('gives every new signup an OnboardingProgress row starting at EMAIL_VERIFICATION', async () => {
    const prisma = getPrisma(app);
    const payload = validSignupPayload();

    const res = await request(app.getHttpServer()).post('/auth/signup').send(payload);
    const company = await prisma.company.findFirst({ where: { createdById: res.body.userId } });

    const progress = await prisma.onboardingProgress.findUnique({
      where: { organizationId_companyId: { organizationId: company!.organizationId, companyId: company!.id } },
    });
    expect(progress).not.toBeNull();
    expect(progress!.currentStep).toBe('EMAIL_VERIFICATION');
  });
});
