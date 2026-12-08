// This file's "Embedded Signup not yet available" test needs META_APP_ID/
// META_CONFIG_ID/META_APP_SECRET to be genuinely absent. Other test files
// (whatsapp-embedded-signup.test.ts, whatsapp-hosted-embedded-signup.test.ts)
// set these unconditionally at their own top level — since the whole suite
// runs sequentially in one process (fileParallelism: false), `process.env`
// mutations persist across files regardless of test file execution order.
// Explicitly clear them here rather than relying on this file happening to
// run first.
delete process.env.META_APP_ID;
delete process.env.META_APP_SECRET;
delete process.env.META_CONFIG_ID;

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { INestApplication } from '@nestjs/common';
import { hashPassword } from '@cloudvision/shared';
import {
  createTestApp,
  getPrisma,
  loginAndGetCookie,
  seedOrgWithUser,
  selectWorkspace,
} from './helpers';
import { FakeMetaGraphClient } from './fake-meta-graph-client';

/** Meta's phone_number_id is globally unique, so each call needs its own
 * value by default — every test creates a fresh company, and the schema
 * now enforces global uniqueness on WhatsAppConnection.phoneNumberId.
 *
 * Manual setup now verifies ownership against Meta before persisting
 * anything, so the claimed WABA/number pair is registered with the fake
 * Graph client here — that is what makes this a *legitimately owned* claim
 * rather than the unverified one the audit flagged. Tests that need the
 * rejection paths deliberately skip this registration. */
function manualPayload(
  fake: FakeMetaGraphClient,
  overrides: Partial<Record<string, string>> = {},
) {
  const uniqueDigits = randomUUID().replace(/\D/g, '').padEnd(15, '1').slice(0, 15);
  const payload = {
    phoneNumberId: uniqueDigits,
    wabaId: `987${uniqueDigits}`.slice(0, 15),
    accessToken: 'EAAG' + 'x'.repeat(40),
    webhookVerifyToken: 'a-verify-token-value',
    ...overrides,
  };
  fake.registerWaba(payload.wabaId, [payload.phoneNumberId]);
  return payload;
}

async function authenticatedMember(
  app: INestApplication,
  role: Parameters<typeof seedOrgWithUser>[1],
) {
  const prisma = getPrisma(app);
  const member = await seedOrgWithUser(prisma, role);
  const cookie = await loginAndGetCookie(app, member.email);
  const selectRes = await selectWorkspace(app, cookie, member.organizationId, member.companyId);
  if (selectRes.status !== 200) {
    throw new Error(
      `Failed to select workspace: ${selectRes.status} ${JSON.stringify(selectRes.body)}`,
    );
  }
  return { ...member, cookie };
}

describe('WhatsApp connection — authorization', () => {
  let app: INestApplication;
  let fakeMeta: FakeMetaGraphClient;

  beforeAll(async () => {
    fakeMeta = new FakeMetaGraphClient();
    app = await createTestApp({ metaClient: fakeMeta });
  });

  afterAll(async () => {
    await app.close();
  });

  it.each(['VIEWER', 'AGENT', 'MANAGER'] as const)(
    '%s cannot save a manual WhatsApp connection',
    async (role) => {
      const member = await authenticatedMember(app, role);
      const res = await request(app.getHttpServer())
        .post('/whatsapp/connection/manual')
        .set('Cookie', member.cookie)
        .send(manualPayload(fakeMeta));
      expect(res.status).toBe(403);
    },
  );

  it.each(['COMPANY_ADMIN', 'ORGANIZATION_OWNER'] as const)(
    '%s can save a manual WhatsApp connection',
    async (role) => {
      const member = await authenticatedMember(app, role);
      const res = await request(app.getHttpServer())
        .post('/whatsapp/connection/manual')
        .set('Cookie', member.cookie)
        .send(manualPayload(fakeMeta));
      expect(res.status).toBe(200);
      expect(res.body.connection).toBeTruthy();
    },
  );

  it('VIEWER can still read the (non-secret) connection summary', async () => {
    const admin = await authenticatedMember(app, 'COMPANY_ADMIN');
    await request(app.getHttpServer())
      .post('/whatsapp/connection/manual')
      .set('Cookie', admin.cookie)
      .send(manualPayload(fakeMeta));

    const prisma = getPrisma(app);
    // Promote a second, VIEWER-role user into the same company so they can
    // read the connection the admin just created.
    const viewerUser = await prisma.user.create({
      data: {
        email: `viewer-${admin.companyId}@example.com`,
        passwordHash: await hashPassword('Viewer-Password-1!'),
        displayName: 'Viewer',
      },
    });
    const orgMembership = await prisma.organizationMembership.create({
      data: {
        organizationId: admin.organizationId,
        userId: viewerUser.id,
        role: 'VIEWER',
        status: 'ACTIVE',
      },
    });
    await prisma.companyMembership.create({
      data: {
        organizationId: admin.organizationId,
        companyId: admin.companyId,
        organizationMembershipId: orgMembership.id,
        userId: viewerUser.id,
        role: 'VIEWER',
        status: 'ACTIVE',
      },
    });

    const viewerCookie = await loginAndGetCookie(app, viewerUser.email, 'Viewer-Password-1!');
    await selectWorkspace(app, viewerCookie, admin.organizationId, admin.companyId);

    const res = await request(app.getHttpServer())
      .get('/whatsapp/connection')
      .set('Cookie', viewerCookie);
    expect(res.status).toBe(200);
    expect(res.body.connection.status).toBe('VERIFYING');
  });

  it('reports Embedded Signup as not yet available, never a fake connection', async () => {
    const member = await authenticatedMember(app, 'VIEWER');
    const res = await request(app.getHttpServer())
      .get('/whatsapp/connection/embedded-signup')
      .set('Cookie', member.cookie);
    expect(res.status).toBe(200);
    expect(res.body.available).toBe(false);
  });
});

describe('WhatsApp connection — token handling', () => {
  let app: INestApplication;
  let fakeMeta: FakeMetaGraphClient;

  beforeAll(async () => {
    fakeMeta = new FakeMetaGraphClient();
    app = await createTestApp({ metaClient: fakeMeta });
  });

  afterAll(async () => {
    await app.close();
  });

  it('encrypts the access token before persisting it — the raw token never appears in the database row', async () => {
    const admin = await authenticatedMember(app, 'COMPANY_ADMIN');
    const payload = manualPayload(fakeMeta);

    const res = await request(app.getHttpServer())
      .post('/whatsapp/connection/manual')
      .set('Cookie', admin.cookie)
      .send(payload);
    expect(res.status).toBe(200);

    const prisma = getPrisma(app);
    const row = await prisma.whatsAppConnection.findUnique({
      where: {
        organizationId_companyId: {
          organizationId: admin.organizationId,
          companyId: admin.companyId,
        },
      },
    });
    expect(row).toBeTruthy();
    expect(row!.encryptedAccessToken).toBeTruthy();
    expect(row!.encryptedAccessToken).not.toContain(payload.accessToken);
    expect(row!.webhookVerifyTokenEncrypted).not.toContain(payload.webhookVerifyToken);
    expect(JSON.stringify(row)).not.toContain(payload.accessToken);
    expect(JSON.stringify(row)).not.toContain(payload.webhookVerifyToken);
  });

  it('never returns the access token or verify token through the API response', async () => {
    const admin = await authenticatedMember(app, 'COMPANY_ADMIN');
    const payload = manualPayload(fakeMeta);

    const saveRes = await request(app.getHttpServer())
      .post('/whatsapp/connection/manual')
      .set('Cookie', admin.cookie)
      .send(payload);

    const serialized = JSON.stringify(saveRes.body);
    expect(serialized).not.toContain(payload.accessToken);
    expect(serialized).not.toContain(payload.webhookVerifyToken);
    expect(saveRes.body.connection.encryptedAccessToken).toBeUndefined();
    expect(saveRes.body.connection.webhookVerifyTokenEncrypted).toBeUndefined();
    expect(saveRes.body.connection.accessTokenEncryptionMetadata).toBeUndefined();

    const getRes = await request(app.getHttpServer())
      .get('/whatsapp/connection')
      .set('Cookie', admin.cookie);
    const getSerialized = JSON.stringify(getRes.body);
    expect(getSerialized).not.toContain(payload.accessToken);
    expect(getSerialized).not.toContain(payload.webhookVerifyToken);
  });

  it('shows only a masked hint of the saved token, never the full value', async () => {
    const admin = await authenticatedMember(app, 'COMPANY_ADMIN');
    const payload = manualPayload(fakeMeta, { accessToken: 'EAAG' + 'z'.repeat(40) + 'LAST4' });

    const res = await request(app.getHttpServer())
      .post('/whatsapp/connection/manual')
      .set('Cookie', admin.cookie)
      .send(payload);

    expect(res.body.connection.maskedAccessTokenHint).toBeTruthy();
    expect(res.body.connection.maskedAccessTokenHint).not.toBe(payload.accessToken);
    expect(res.body.connection.maskedAccessTokenHint.endsWith(payload.accessToken.slice(-4))).toBe(
      true,
    );
    expect(res.body.connection.hasAccessToken).toBe(true);
  });

  it('enforces one connection per company — saving twice updates the same row rather than creating a duplicate', async () => {
    const admin = await authenticatedMember(app, 'COMPANY_ADMIN');
    const firstPhoneNumberId = randomUUID().replace(/\D/g, '').padEnd(15, '1').slice(0, 15);
    const secondPhoneNumberId = randomUUID().replace(/\D/g, '').padEnd(15, '2').slice(0, 15);

    const firstRes = await request(app.getHttpServer())
      .post('/whatsapp/connection/manual')
      .set('Cookie', admin.cookie)
      .send(manualPayload(fakeMeta, { phoneNumberId: firstPhoneNumberId }));
    expect(firstRes.status).toBe(200);

    const secondRes = await request(app.getHttpServer())
      .post('/whatsapp/connection/manual')
      .set('Cookie', admin.cookie)
      .send(manualPayload(fakeMeta, { phoneNumberId: secondPhoneNumberId }));
    expect(secondRes.status).toBe(200);

    const prisma = getPrisma(app);
    const rows = await prisma.whatsAppConnection.findMany({
      where: { organizationId: admin.organizationId, companyId: admin.companyId },
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.phoneNumberId).toBe(secondPhoneNumberId);
  });

  it("cross-tenant connection access is rejected — a second company never sees the first company's connection", async () => {
    const adminA = await authenticatedMember(app, 'COMPANY_ADMIN');
    await request(app.getHttpServer())
      .post('/whatsapp/connection/manual')
      .set('Cookie', adminA.cookie)
      .send(manualPayload(fakeMeta));

    const adminB = await authenticatedMember(app, 'COMPANY_ADMIN');
    const res = await request(app.getHttpServer())
      .get('/whatsapp/connection')
      .set('Cookie', adminB.cookie);

    expect(res.status).toBe(200);
    expect(res.body.connection).toBeNull();
  });

  it('rejects an incomplete manual setup payload', async () => {
    const admin = await authenticatedMember(app, 'COMPANY_ADMIN');
    const res = await request(app.getHttpServer())
      .post('/whatsapp/connection/manual')
      .set('Cookie', admin.cookie)
      .send({ phoneNumberId: '123', wabaId: '456' });
    expect(res.status).toBe(400);
  });
});
