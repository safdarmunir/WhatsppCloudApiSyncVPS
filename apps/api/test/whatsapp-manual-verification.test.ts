// Embedded Signup must stay configured for the last test in this file,
// which proves the new manual-setup verification did not disturb it. Set at
// module scope for the same reason the other WhatsApp test files do:
// process.env mutations persist across files in the single test process.
process.env.META_APP_ID = 'test-meta-app-id';
process.env.META_APP_SECRET = 'test-meta-app-secret-value';
process.env.META_CONFIG_ID = 'test-meta-config-id';
process.env.META_GRAPH_API_VERSION = 'v21.0';

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { INestApplication } from '@nestjs/common';
import {
  createTestApp,
  getPrisma,
  loginAndGetCookie,
  seedOrgWithUser,
  selectWorkspace,
} from './helpers';
import { FakeMetaGraphClient } from './fake-meta-graph-client';

/**
 * P1 regression suite — manual WhatsApp connection ownership verification.
 *
 * The audit found that POST /whatsapp/connection/manual persisted a
 * client-supplied phoneNumberId/wabaId without ever asking Meta whether the
 * caller controlled them. Because WhatsAppConnection.phoneNumberId is
 * globally unique and is the key inbound webhooks are routed by, a tenant
 * could claim another tenant's number and receive their inbound WhatsApp
 * messages in its own Inbox.
 */
describe('Manual WhatsApp connection — ownership verification', () => {
  let app: INestApplication;
  let fakeMeta: FakeMetaGraphClient;

  beforeAll(async () => {
    fakeMeta = new FakeMetaGraphClient();
    app = await createTestApp({ metaClient: fakeMeta });
  });

  afterAll(async () => {
    await app.close();
  });

  async function admin() {
    const prisma = getPrisma(app);
    const member = await seedOrgWithUser(prisma, 'COMPANY_ADMIN');
    const cookie = await loginAndGetCookie(app, member.email);
    const selectRes = await selectWorkspace(app, cookie, member.organizationId, member.companyId);
    if (selectRes.status !== 200) {
      throw new Error(`Failed to select workspace: ${selectRes.status}`);
    }
    return { ...member, cookie };
  }

  function ids() {
    const digits = randomUUID().replace(/\D/g, '').padEnd(15, '1').slice(0, 15);
    return { phoneNumberId: digits, wabaId: `987${digits}`.slice(0, 15) };
  }

  const ACCESS_TOKEN = 'EAAG' + 'x'.repeat(40);

  function save(cookie: string, body: Record<string, string>) {
    return request(app.getHttpServer())
      .post('/whatsapp/connection/manual')
      .set('Cookie', cookie)
      .send({ accessToken: ACCESS_TOKEN, webhookVerifyToken: 'a-verify-token-value', ...body });
  }

  it('1. accepts a genuinely-owned phone number + WABA pair', async () => {
    const member = await admin();
    const { phoneNumberId, wabaId } = ids();
    fakeMeta.registerWaba(wabaId, [phoneNumberId]);

    const res = await save(member.cookie, { phoneNumberId, wabaId });

    expect(res.status).toBe(200);
    expect(res.body.connection.phoneNumberId).toBe(phoneNumberId);
    expect(res.body.connection.wabaId).toBe(wabaId);
    // Verification actually happened against Meta, in both directions.
    expect(fakeMeta.listPhoneNumbersCalls.some((call) => call.wabaId === wabaId)).toBe(true);
    expect(fakeMeta.phoneDetailCalls.some((call) => call.phoneNumberId === phoneNumberId)).toBe(true);
  });

  it('2. rejects a phoneNumberId Meta does not recognise', async () => {
    const member = await admin();
    const { wabaId } = ids();
    const realNumber = ids().phoneNumberId;
    // The WABA exists and is reachable, but the claimed number is not one of its numbers.
    fakeMeta.registerWaba(wabaId, [realNumber]);

    const res = await save(member.cookie, { phoneNumberId: ids().phoneNumberId, wabaId });

    expect(res.status).toBe(409);
    expect(res.body.message).toMatch(/does not belong to the specified/i);
  });

  it('3. rejects a WABA the credentials cannot access', async () => {
    const member = await admin();
    const { phoneNumberId, wabaId } = ids();
    // Never registered with the fake — Meta reports it as non-existent.

    const res = await save(member.cookie, { phoneNumberId, wabaId });

    expect(res.status).toBe(409);
    expect(res.body.message).toMatch(/cannot access whatsapp business account/i);
  });

  it('4. rejects a phone number that belongs to a DIFFERENT WABA', async () => {
    const member = await admin();
    const victim = ids();
    const attacker = ids();
    fakeMeta.registerWaba(victim.wabaId, [victim.phoneNumberId]);
    fakeMeta.registerWaba(attacker.wabaId, [attacker.phoneNumberId]);

    // Claim the victim's number under the attacker's own (legitimately
    // accessible) WABA — the exact cross-WABA borrow the audit described.
    const res = await save(member.cookie, {
      phoneNumberId: victim.phoneNumberId,
      wabaId: attacker.wabaId,
    });

    expect(res.status).toBe(409);
    expect(res.body.message).toMatch(/does not belong to the specified/i);
  });

  it('5. rejects a mismatched pair even when both ids individually exist', async () => {
    const member = await admin();
    const a = ids();
    const b = ids();
    fakeMeta.registerWaba(a.wabaId, [a.phoneNumberId]);
    fakeMeta.registerWaba(b.wabaId, [b.phoneNumberId]);

    const res = await save(member.cookie, { phoneNumberId: a.phoneNumberId, wabaId: b.wabaId });

    expect(res.status).toBe(409);
    // Nothing was persisted for this workspace.
    const prisma = getPrisma(app);
    const row = await prisma.whatsAppConnection.findUnique({
      where: {
        organizationId_companyId: {
          organizationId: member.organizationId,
          companyId: member.companyId,
        },
      },
    });
    expect(row).toBeNull();
  });

  it('6. rejects unauthorized Meta credentials, without echoing the token', async () => {
    const member = await admin();
    const { phoneNumberId, wabaId } = ids();
    fakeMeta.registerWaba(wabaId, [phoneNumberId]);
    const badToken = 'EAAG' + 'b'.repeat(40);
    fakeMeta.unauthorizedTokens.add(badToken);

    const res = await request(app.getHttpServer())
      .post('/whatsapp/connection/manual')
      .set('Cookie', member.cookie)
      .send({
        phoneNumberId,
        wabaId,
        accessToken: badToken,
        webhookVerifyToken: 'a-verify-token-value',
      });

    expect(res.status).toBe(409);
    expect(JSON.stringify(res.body)).not.toContain(badToken);
  });

  it('7. returns a clean 409 (never a raw 500) when the number is already connected elsewhere', async () => {
    const first = await admin();
    const second = await admin();
    const { phoneNumberId, wabaId } = ids();
    fakeMeta.registerWaba(wabaId, [phoneNumberId]);

    const firstRes = await save(first.cookie, { phoneNumberId, wabaId });
    expect(firstRes.status).toBe(200);

    // A second workspace that can also legitimately prove ownership still
    // collides on the global uniqueness constraint.
    const secondRes = await save(second.cookie, { phoneNumberId, wabaId });
    expect(secondRes.status).toBe(409);
    expect(secondRes.status).not.toBe(500);
    expect(secondRes.body.message).toMatch(/already connected to another workspace/i);
  });

  it('8. blocks the cross-tenant hijack: a tenant cannot claim a number it cannot prove it owns', async () => {
    const victim = await admin();
    const attacker = await admin();
    const victimIds = ids();
    fakeMeta.registerWaba(victimIds.wabaId, [victimIds.phoneNumberId]);

    const victimRes = await save(victim.cookie, victimIds);
    expect(victimRes.status).toBe(200);

    // The attacker names the victim's real phone number, but pairs it with a
    // WABA their credentials cannot access.
    const attackerRes = await save(attacker.cookie, {
      phoneNumberId: victimIds.phoneNumberId,
      wabaId: ids().wabaId,
    });
    expect(attackerRes.status).toBe(409);

    // The victim's connection is untouched, and the attacker stored nothing.
    const prisma = getPrisma(app);
    const victimRow = await prisma.whatsAppConnection.findUnique({
      where: {
        organizationId_companyId: {
          organizationId: victim.organizationId,
          companyId: victim.companyId,
        },
      },
    });
    expect(victimRow?.phoneNumberId).toBe(victimIds.phoneNumberId);

    const attackerRow = await prisma.whatsAppConnection.findUnique({
      where: {
        organizationId_companyId: {
          organizationId: attacker.organizationId,
          companyId: attacker.companyId,
        },
      },
    });
    expect(attackerRow).toBeNull();
  });

  it('9. leaves Embedded Signup working — it has its own Meta verification and is unaffected', async () => {
    const member = await admin();
    const { phoneNumberId, wabaId } = ids();
    fakeMeta.registerWaba(wabaId, [phoneNumberId]);

    const res = await request(app.getHttpServer())
      .post('/whatsapp/connection/embedded-signup/callback')
      .set('Cookie', member.cookie)
      .send({
        code: 'fake-auth-code-from-fb-login',
        wabaId,
        phoneNumberId,
        businessId: '333000333000333',
      });

    expect(res.status).toBe(200);
    expect(res.body.connection.phoneNumberId).toBe(phoneNumberId);
    expect(res.body.connection.status).toBe('CONNECTED');
  });

  it('never persists a rejected claim, so a failed attempt cannot disturb an existing connection', async () => {
    const member = await admin();
    const good = ids();
    fakeMeta.registerWaba(good.wabaId, [good.phoneNumberId]);

    const saved = await save(member.cookie, good);
    expect(saved.status).toBe(200);

    // Now attempt an unverifiable claim from the same workspace.
    const rejected = await save(member.cookie, ids());
    expect(rejected.status).toBe(409);

    const prisma = getPrisma(app);
    const row = await prisma.whatsAppConnection.findUnique({
      where: {
        organizationId_companyId: {
          organizationId: member.organizationId,
          companyId: member.companyId,
        },
      },
    });
    // Still the original, verified connection — untouched.
    expect(row?.phoneNumberId).toBe(good.phoneNumberId);
  });
});
