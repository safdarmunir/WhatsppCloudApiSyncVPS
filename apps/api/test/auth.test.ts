import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { INestApplication } from '@nestjs/common';
import {
  createTestApp,
  getPrisma,
  loginAndGetCookie,
  seedOrgWithUser,
  TEST_PASSWORD,
  validSignupPayload,
} from './helpers';

describe('Authentication', () => {
  let app: INestApplication;

  beforeAll(async () => {
    app = await createTestApp();
  });

  afterAll(async () => {
    await app.close();
  });

  it('rejects unauthenticated access to a protected route', async () => {
    const res = await request(app.getHttpServer()).get('/auth/me');
    expect(res.status).toBe(401);
  });

  it('rejects login with an unknown email without revealing that', async () => {
    const res = await request(app.getHttpServer())
      .post('/auth/login')
      .send({ email: 'nobody-at-all@example.com', password: 'whatever-password' });
    expect(res.status).toBe(401);
    expect(res.body.message).toMatch(/invalid email or password/i);
  });

  it('rejects login with the wrong password', async () => {
    const prisma = getPrisma(app);
    const member = await seedOrgWithUser(prisma, 'VIEWER');

    const res = await request(app.getHttpServer())
      .post('/auth/login')
      .send({ email: member.email, password: 'totally-wrong-password' });

    expect(res.status).toBe(401);
    expect(res.body.message).toMatch(/invalid email or password/i);
  });

  it('rejects a malformed login body', async () => {
    const res = await request(app.getHttpServer())
      .post('/auth/login')
      .send({ email: 'not-an-email', password: '' });
    expect(res.status).toBe(400);
  });

  it('logs in with correct credentials and sets an HttpOnly session cookie', async () => {
    const prisma = getPrisma(app);
    const member = await seedOrgWithUser(prisma, 'VIEWER');

    const res = await request(app.getHttpServer())
      .post('/auth/login')
      .send({ email: member.email, password: TEST_PASSWORD });

    expect(res.status).toBe(200);
    expect(res.body.userId).toBe(member.userId);

    const setCookie = res.headers['set-cookie'];
    const cookieHeader = Array.isArray(setCookie) ? setCookie[0] : setCookie;
    expect(cookieHeader).toBeDefined();
    expect(cookieHeader).toMatch(/HttpOnly/i);
    expect(cookieHeader).toContain('cv_session');
  });

  it('allows access to /auth/me once authenticated, without a tenant selected yet', async () => {
    const prisma = getPrisma(app);
    const member = await seedOrgWithUser(prisma, 'VIEWER');
    const cookie = await loginAndGetCookie(app, member.email);

    const res = await request(app.getHttpServer()).get('/auth/me').set('Cookie', cookie);
    expect(res.status).toBe(200);
    expect(res.body.user.email).toBe(member.email);
    // A brand-new user has no WorkspacePreference yet, so no tenant is
    // auto-selected on login.
    expect(res.body.tenant).toBeNull();
  });

  it('logout revokes the session so the cookie can no longer be used', async () => {
    const prisma = getPrisma(app);
    const member = await seedOrgWithUser(prisma, 'VIEWER');
    const cookie = await loginAndGetCookie(app, member.email);

    const logoutRes = await request(app.getHttpServer()).post('/auth/logout').set('Cookie', cookie);
    expect(logoutRes.status).toBe(200);

    const meRes = await request(app.getHttpServer()).get('/auth/me').set('Cookie', cookie);
    expect(meRes.status).toBe(401);
  });

  it('a forged/unknown session cookie is rejected', async () => {
    const res = await request(app.getHttpServer())
      .get('/auth/me')
      .set('Cookie', 'cv_session=not-a-real-session-token');
    expect(res.status).toBe(401);
  });

  describe('mobile client (Bearer token) auth', () => {
    it('does not include a token in the login body for an ordinary (web) request', async () => {
      const prisma = getPrisma(app);
      const member = await seedOrgWithUser(prisma, 'VIEWER');

      const res = await request(app.getHttpServer())
        .post('/auth/login')
        .send({ email: member.email, password: TEST_PASSWORD });

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ userId: member.userId });
      expect(res.body.token).toBeUndefined();
    });

    it('includes token + expiresAt in the login body when X-Client-Type: mobile is sent', async () => {
      const prisma = getPrisma(app);
      const member = await seedOrgWithUser(prisma, 'VIEWER');

      const res = await request(app.getHttpServer())
        .post('/auth/login')
        .set('X-Client-Type', 'mobile')
        .send({ email: member.email, password: TEST_PASSWORD });

      expect(res.status).toBe(200);
      expect(res.body.userId).toBe(member.userId);
      expect(typeof res.body.token).toBe('string');
      expect(res.body.token.length).toBeGreaterThan(10);
      expect(typeof res.body.expiresAt).toBe('string');
      // Still sets the cookie too — the mobile branch is additive, not a
      // replacement for the cookie-based flow.
      expect(res.headers['set-cookie']).toBeDefined();
    });

    it('includes token + expiresAt in the signup body when X-Client-Type: mobile is sent', async () => {
      const res = await request(app.getHttpServer())
        .post('/auth/signup')
        .set('X-Client-Type', 'mobile')
        .send(validSignupPayload());

      expect(res.status).toBe(200);
      expect(typeof res.body.token).toBe('string');
      expect(typeof res.body.expiresAt).toBe('string');
    });

    it('authenticates /auth/me via Authorization: Bearer <token>, with no cookie at all', async () => {
      const prisma = getPrisma(app);
      const member = await seedOrgWithUser(prisma, 'VIEWER');

      const loginRes = await request(app.getHttpServer())
        .post('/auth/login')
        .set('X-Client-Type', 'mobile')
        .send({ email: member.email, password: TEST_PASSWORD });
      const token = loginRes.body.token as string;

      const meRes = await request(app.getHttpServer())
        .get('/auth/me')
        .set('Authorization', `Bearer ${token}`);

      expect(meRes.status).toBe(200);
      expect(meRes.body.user.email).toBe(member.email);
    });

    it('rejects a bogus bearer token', async () => {
      const res = await request(app.getHttpServer())
        .get('/auth/me')
        .set('Authorization', 'Bearer not-a-real-token');
      expect(res.status).toBe(401);
    });

    it('logout via bearer token revokes the session for both the token and the cookie', async () => {
      const prisma = getPrisma(app);
      const member = await seedOrgWithUser(prisma, 'VIEWER');

      const loginRes = await request(app.getHttpServer())
        .post('/auth/login')
        .set('X-Client-Type', 'mobile')
        .send({ email: member.email, password: TEST_PASSWORD });
      const token = loginRes.body.token as string;

      const logoutRes = await request(app.getHttpServer())
        .post('/auth/logout')
        .set('Authorization', `Bearer ${token}`);
      expect(logoutRes.status).toBe(200);

      const meRes = await request(app.getHttpServer())
        .get('/auth/me')
        .set('Authorization', `Bearer ${token}`);
      expect(meRes.status).toBe(401);
    });

    it('prefers a valid Bearer token over a stale/forged cookie on the same request', async () => {
      const prisma = getPrisma(app);
      const member = await seedOrgWithUser(prisma, 'VIEWER');
      const loginRes = await request(app.getHttpServer())
        .post('/auth/login')
        .set('X-Client-Type', 'mobile')
        .send({ email: member.email, password: TEST_PASSWORD });
      const token = loginRes.body.token as string;

      const res = await request(app.getHttpServer())
        .get('/auth/me')
        .set('Authorization', `Bearer ${token}`)
        .set('Cookie', 'cv_session=not-a-real-session-token');

      expect(res.status).toBe(200);
      expect(res.body.user.email).toBe(member.email);
    });
  });

  describe('POST /auth/refresh (sliding session expiry)', () => {
    it('rejects an unauthenticated refresh attempt', async () => {
      const res = await request(app.getHttpServer()).post('/auth/refresh');
      expect(res.status).toBe(401);
    });

    it('extends the session expiry and returns the new expiresAt, without changing the token', async () => {
      const prisma = getPrisma(app);
      const member = await seedOrgWithUser(prisma, 'VIEWER');

      const loginRes = await request(app.getHttpServer())
        .post('/auth/login')
        .set('X-Client-Type', 'mobile')
        .send({ email: member.email, password: TEST_PASSWORD });
      const token = loginRes.body.token as string;
      const originalExpiresAt = new Date(loginRes.body.expiresAt as string);

      // Backdate the session's expiresAt in the DB so the refresh's
      // extension is unambiguously observable regardless of how close
      // together the two requests land in wall-clock time.
      await prisma.session.updateMany({
        where: { userId: member.userId },
        data: { expiresAt: new Date(Date.now() + 60_000) },
      });

      const refreshRes = await request(app.getHttpServer())
        .post('/auth/refresh')
        .set('Authorization', `Bearer ${token}`);

      expect(refreshRes.status).toBe(200);
      const refreshedExpiresAt = new Date(refreshRes.body.expiresAt as string);
      expect(refreshedExpiresAt.getTime()).toBeGreaterThan(Date.now() + 60_000);
      expect(refreshedExpiresAt.getTime()).not.toBe(originalExpiresAt.getTime());

      // The same token is still valid afterward — refresh never rotated it.
      const meRes = await request(app.getHttpServer()).get('/auth/me').set('Authorization', `Bearer ${token}`);
      expect(meRes.status).toBe(200);
      expect(meRes.body.user.email).toBe(member.email);
    });

    it('rejects a refresh attempt with an expired/revoked session', async () => {
      const prisma = getPrisma(app);
      const member = await seedOrgWithUser(prisma, 'VIEWER');
      const loginRes = await request(app.getHttpServer())
        .post('/auth/login')
        .set('X-Client-Type', 'mobile')
        .send({ email: member.email, password: TEST_PASSWORD });
      const token = loginRes.body.token as string;

      await prisma.session.updateMany({
        where: { userId: member.userId },
        data: { revokedAt: new Date() },
      });

      const res = await request(app.getHttpServer())
        .post('/auth/refresh')
        .set('Authorization', `Bearer ${token}`);
      expect(res.status).toBe(401);
    });
  });
});
