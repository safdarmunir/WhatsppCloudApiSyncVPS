import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { INestApplication } from '@nestjs/common';
import { createTestApp, getPrisma, loginAndGetCookie, seedOrgWithUser } from './helpers';

describe('Devices (push token registration)', () => {
  let app: INestApplication;

  beforeAll(async () => {
    app = await createTestApp();
  });

  afterAll(async () => {
    await app.close();
  });

  it('rejects an unauthenticated request', async () => {
    const res = await request(app.getHttpServer())
      .post('/devices/push-token')
      .send({ expoPushToken: 'ExponentPushToken[abc123]', platform: 'android' });
    expect(res.status).toBe(401);
  });

  it('rejects a malformed body', async () => {
    const prisma = getPrisma(app);
    const member = await seedOrgWithUser(prisma, 'VIEWER');
    const cookie = await loginAndGetCookie(app, member.email);

    const res = await request(app.getHttpServer())
      .post('/devices/push-token')
      .set('Cookie', cookie)
      .send({ expoPushToken: '', platform: 'windows-phone' });
    expect(res.status).toBe(400);
  });

  it('registers a push token for the authenticated user (no workspace/tenant required)', async () => {
    const prisma = getPrisma(app);
    const member = await seedOrgWithUser(prisma, 'VIEWER');
    const cookie = await loginAndGetCookie(app, member.email);

    const res = await request(app.getHttpServer())
      .post('/devices/push-token')
      .set('Cookie', cookie)
      .send({ expoPushToken: 'ExponentPushToken[devices-test-1]', platform: 'ios' });

    expect(res.status).toBe(200);
    expect(res.body.registered).toBe(true);

    const stored = await prisma.pushToken.findUnique({
      where: { expoPushToken: 'ExponentPushToken[devices-test-1]' },
    });
    expect(stored?.userId).toBe(member.userId);
    expect(stored?.platform).toBe('IOS');
  });

  it('re-registering the same token updates lastSeenAt instead of creating a duplicate row', async () => {
    const prisma = getPrisma(app);
    const member = await seedOrgWithUser(prisma, 'VIEWER');
    const cookie = await loginAndGetCookie(app, member.email);
    const token = 'ExponentPushToken[devices-test-2]';

    const first = await request(app.getHttpServer())
      .post('/devices/push-token')
      .set('Cookie', cookie)
      .send({ expoPushToken: token, platform: 'android' });
    expect(first.status).toBe(200);

    const second = await request(app.getHttpServer())
      .post('/devices/push-token')
      .set('Cookie', cookie)
      .send({ expoPushToken: token, platform: 'android' });
    expect(second.status).toBe(200);
    expect(second.body.id).toBe(first.body.id);

    const count = await prisma.pushToken.count({ where: { expoPushToken: token } });
    expect(count).toBe(1);
  });

  it('works via Authorization: Bearer as well as the cookie', async () => {
    const prisma = getPrisma(app);
    const member = await seedOrgWithUser(prisma, 'VIEWER');

    const loginRes = await request(app.getHttpServer())
      .post('/auth/login')
      .set('X-Client-Type', 'mobile')
      .send({ email: member.email, password: 'Sup3r-Secret-Password!' });
    const token = loginRes.body.token as string;

    const res = await request(app.getHttpServer())
      .post('/devices/push-token')
      .set('Authorization', `Bearer ${token}`)
      .send({ expoPushToken: 'ExponentPushToken[devices-test-3]', platform: 'android' });

    expect(res.status).toBe(200);
  });
});
