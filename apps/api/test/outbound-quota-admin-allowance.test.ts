import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { INestApplication } from '@nestjs/common';
import { RateLimitGuard } from '../src/common/rate-limit.guard';
import { OutboundMessageQuotaService } from '../src/entitlements/outbound-message-quota.service';
import {
  createTestApp,
  getPrisma,
  grantPlan,
  loginAndGetCookie,
  seedOrgWithUser,
  seedSuperAdminUser,
  selectWorkspace,
  type PlanEntitlementOverrides,
} from './helpers';
import { FakeMetaGraphClient } from './fake-meta-graph-client';

function newWaId(): string {
  return `9230${randomUUID().replace(/\D/g, '').padEnd(8, '5').slice(0, 8)}`;
}

interface Workspace {
  userId: string;
  organizationId: string;
  companyId: string;
  cookie: string;
  connectionId: string;
}

/**
 * SUPER_ADMIN quota adjustment.
 *
 * effectiveLimit = plan.monthlyOutboundMessageLimit + active admin allowance.
 * The shared Plan row is never modified, recorded usage is never reset, and
 * only a platform admin can grant or revoke.
 */
describe('Outbound quota: SUPER_ADMIN additional allowance', () => {
  let app: INestApplication;
  let fakeMeta: FakeMetaGraphClient;

  beforeAll(async () => {
    fakeMeta = new FakeMetaGraphClient();
    app = await createTestApp({ metaClient: fakeMeta });
  });

  afterAll(async () => {
    await app.close();
  });

  afterEach(() => {
    RateLimitGuard.resetForTests();
  });

  const prisma = () => getPrisma(app);
  const http = () => request(app.getHttpServer());
  const quota = () => app.get(OutboundMessageQuotaService);

  async function workspace(entitlements: PlanEntitlementOverrides = {}): Promise<Workspace> {
    const member = await seedOrgWithUser(prisma(), 'COMPANY_ADMIN');
    await grantPlan(prisma(), member, entitlements);
    const cookie = await loginAndGetCookie(app, member.email);
    await selectWorkspace(app, cookie, member.organizationId, member.companyId);

    const phoneNumberId = randomUUID().replace(/\D/g, '').padEnd(15, '3').slice(0, 15);
    const wabaId = `waba${phoneNumberId}`.slice(0, 15);
    fakeMeta.registerWaba(wabaId, [phoneNumberId]);
    const res = await http()
      .post('/whatsapp/connection/manual')
      .set('Cookie', cookie)
      .send({
        phoneNumberId,
        wabaId,
        accessToken: `EAAG${'x'.repeat(40)}`,
        webhookVerifyToken: 'a-verify-token-value',
      });
    if (res.status !== 200) throw new Error(`connect failed: ${res.status}`);
    const connection = await prisma().whatsAppConnection.findFirstOrThrow({
      where: { companyId: member.companyId },
    });
    return { ...member, cookie, connectionId: connection.id };
  }

  async function superAdmin(): Promise<string> {
    const admin = await seedSuperAdminUser(prisma());
    return loginAndGetCookie(app, admin.email);
  }

  async function approvedTemplate(ws: Workspace) {
    return prisma().whatsAppTemplate.create({
      data: {
        organizationId: ws.organizationId,
        companyId: ws.companyId,
        connectionId: ws.connectionId,
        name: `promo_${randomUUID().replace(/-/g, '').slice(0, 10)}`,
        language: 'en_US',
        status: 'APPROVED',
        components: [{ type: 'BODY', text: 'Hello there' }],
        lastSyncedAt: new Date(),
      },
    });
  }

  const sendTemplate = (ws: Workspace, name: string) =>
    http()
      .post('/templates/send')
      .set('Cookie', ws.cookie)
      .send({ to: `+${newWaId()}`, templateName: name, language: 'en_US' });

  const grant = (adminCookie: string, companyId: string, body: Record<string, unknown>) =>
    http()
      .post(`/admin/workspaces/${companyId}/outbound-quota/allowance`)
      .set('Cookie', adminCookie)
      .send(body);

  const usageOf = (ws: Workspace) => quota().usage(ws.organizationId, ws.companyId);

  // --- authorization ----------------------------------------------------------

  it('1. a workspace admin cannot grant themselves allowance', async () => {
    const ws = await workspace({ monthlyOutboundMessageLimit: 1 });

    const res = await grant(ws.cookie, ws.companyId, {
      additionalMessages: 500,
      reason: 'let me in please',
    });
    expect(res.status).toBe(403);

    // Reading the admin view is equally off-limits.
    expect(
      (
        await http()
          .get(`/admin/workspaces/${ws.companyId}/outbound-quota`)
          .set('Cookie', ws.cookie)
      ).status,
    ).toBe(403);
    expect((await usageOf(ws)).limit).toBe(1);
  });

  it('an unauthenticated caller cannot grant allowance', async () => {
    const ws = await workspace({ monthlyOutboundMessageLimit: 1 });
    const res = await http()
      .post(`/admin/workspaces/${ws.companyId}/outbound-quota/allowance`)
      .send({ additionalMessages: 500, reason: 'anonymous attempt' });
    expect([401, 403]).toContain(res.status);
    expect((await usageOf(ws)).limit).toBe(1);
  });

  // --- granting -----------------------------------------------------------------

  it('2 + 3. a SUPER_ADMIN can grant, and 1,000 base + 500 = 1,500 effective', async () => {
    const ws = await workspace({ monthlyOutboundMessageLimit: 1000 });
    const admin = await superAdmin();

    const res = await grant(admin, ws.companyId, {
      additionalMessages: 500,
      reason: 'Goodwill credit after the March outage.',
    });
    expect(res.status).toBe(201);
    expect(res.body.grant.additionalMessages).toBe(500);

    const usage = await usageOf(ws);
    expect(usage.planLimit).toBe(1000);
    expect(usage.additionalAllowance).toBe(500);
    expect(usage.limit).toBe(1500);
    expect(usage.remaining).toBe(1500);

    // The shared Plan row itself is untouched.
    const subscription = await prisma().workspaceSubscription.findUniqueOrThrow({
      where: {
        organizationId_companyId: { organizationId: ws.organizationId, companyId: ws.companyId },
      },
      include: { plan: true },
    });
    expect(subscription.plan.monthlyOutboundMessageLimit).toBe(1000);
  });

  it('4 + 8. a blocked workspace sends again immediately, and usage is not reset', async () => {
    const ws = await workspace({ monthlyOutboundMessageLimit: 2 });
    const admin = await superAdmin();
    const template = await approvedTemplate(ws);

    await sendTemplate(ws, template.name);
    await sendTemplate(ws, template.name);
    expect((await sendTemplate(ws, template.name)).status).toBe(403);
    expect((await usageOf(ws)).used).toBe(2);

    expect(
      (
        await grant(admin, ws.companyId, {
          additionalMessages: 3,
          reason: 'Customer bought a top-up.',
        })
      ).status,
    ).toBe(201);

    const usage = await usageOf(ws);
    expect(usage.used).toBe(2); // usage preserved, not reset
    expect(usage.limit).toBe(5);
    expect(usage.remaining).toBe(3);

    expect((await sendTemplate(ws, template.name)).status).toBe(200);
    expect((await usageOf(ws)).used).toBe(3);
  });

  it('12. a non-positive or non-integer allowance is rejected, and a reason is required', async () => {
    const ws = await workspace({ monthlyOutboundMessageLimit: 100 });
    const admin = await superAdmin();

    for (const body of [
      { additionalMessages: 0, reason: 'zero is not a grant' },
      { additionalMessages: -500, reason: 'negative is not a grant' },
      { additionalMessages: 1.5, reason: 'fractional is not a grant' },
      { additionalMessages: 500 }, // no reason
      { additionalMessages: 500, reason: 'x' }, // reason too short
    ]) {
      const res = await grant(admin, ws.companyId, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    expect((await usageOf(ws)).additionalAllowance).toBe(0);
  });

  // --- scope, tenancy and revocation ------------------------------------------

  it('6. one workspace’s allowance never affects another', async () => {
    const a = await workspace({ monthlyOutboundMessageLimit: 100 });
    const b = await workspace({ monthlyOutboundMessageLimit: 100 });
    const admin = await superAdmin();

    await grant(admin, a.companyId, {
      additionalMessages: 900,
      reason: 'Enterprise pilot for tenant A.',
    });

    expect((await usageOf(a)).limit).toBe(1000);
    expect((await usageOf(b)).limit).toBe(100);
    expect((await usageOf(b)).additionalAllowance).toBe(0);
  });

  it('7. a CURRENT_MONTH grant does not leak into another month, but a PERSISTENT one does', async () => {
    const ws = await workspace({ monthlyOutboundMessageLimit: 100 });
    const admin = await superAdmin();
    const nextMonth = new Date(
      Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() + 1, 15),
    );

    await grant(admin, ws.companyId, {
      additionalMessages: 400,
      reason: 'One-off credit for this month only.',
      scope: 'CURRENT_MONTH',
    });
    expect((await usageOf(ws)).limit).toBe(500);
    // Next month falls back to the plan alone.
    expect((await quota().usage(ws.organizationId, ws.companyId, nextMonth)).limit).toBe(100);

    await grant(admin, ws.companyId, {
      additionalMessages: 50,
      reason: 'Ongoing uplift until renegotiated.',
      scope: 'PERSISTENT',
    });
    expect((await usageOf(ws)).limit).toBe(550); // 100 + 400 + 50
    expect((await quota().usage(ws.organizationId, ws.companyId, nextMonth)).limit).toBe(150); // 100 + 50
  });

  it('9. revoking below current usage clamps remaining to 0 and blocks further sends', async () => {
    const ws = await workspace({ monthlyOutboundMessageLimit: 1 });
    const admin = await superAdmin();
    const template = await approvedTemplate(ws);

    const granted = await grant(admin, ws.companyId, {
      additionalMessages: 4,
      reason: 'Temporary uplift.',
    });
    expect(granted.status).toBe(201);
    for (let i = 0; i < 4; i += 1) expect((await sendTemplate(ws, template.name)).status).toBe(200);
    expect((await usageOf(ws)).used).toBe(4);

    const revoke = await http()
      .post(`/admin/outbound-quota/allowance/${granted.body.grant.id}/revoke`)
      .set('Cookie', admin)
      .send({ reason: 'Uplift ended.' });
    expect(revoke.status).toBe(200);
    expect(revoke.body.grant.active).toBe(false);

    const usage = await usageOf(ws);
    expect(usage.limit).toBe(1); // back to the plan
    expect(usage.used).toBe(4); // history untouched
    expect(usage.remaining).toBe(0); // never negative
    expect((await sendTemplate(ws, template.name)).status).toBe(403);
  });

  it('11. the grant audit record preserves who, what, why and when', async () => {
    const ws = await workspace({ monthlyOutboundMessageLimit: 100 });
    const adminUser = await seedSuperAdminUser(prisma());
    const admin = await loginAndGetCookie(app, adminUser.email);

    const res = await grant(admin, ws.companyId, {
      additionalMessages: 250,
      reason: 'Approved by finance, ticket CV-4821.',
      scope: 'CURRENT_MONTH',
    });
    expect(res.status).toBe(201);

    const row = await prisma().outboundQuotaAllowance.findUniqueOrThrow({
      where: { id: res.body.grant.id },
    });
    expect(row.organizationId).toBe(ws.organizationId);
    expect(row.companyId).toBe(ws.companyId);
    expect(row.additionalMessages).toBe(250);
    expect(row.reason).toBe('Approved by finance, ticket CV-4821.');
    expect(row.grantedByUserId).toBe(adminUser.userId);
    expect(row.grantedAt).toBeInstanceOf(Date);
    expect(row.periodStart).not.toBeNull();
    expect(row.revokedAt).toBeNull();

    // And it is visible, attributed, in the admin view.
    const view = await http()
      .get(`/admin/workspaces/${ws.companyId}/outbound-quota`)
      .set('Cookie', admin);
    expect(view.status).toBe(200);
    expect(view.body.quota.usage).toMatchObject({
      planLimit: 100,
      additionalAllowance: 250,
      limit: 350,
    });
    const listed = view.body.quota.grants.find((g: { id: string }) => g.id === res.body.grant.id);
    expect(listed).toMatchObject({ additionalMessages: 250, active: true, scope: 'CURRENT_MONTH' });
    expect(listed.grantedByName).toBeTruthy();
  });

  // --- campaigns and concurrency -------------------------------------------------

  it('5. a campaign is admitted against the increased effective limit', async () => {
    const ws = await workspace({ monthlyOutboundMessageLimit: 2, contactLimit: 1000 });
    const admin = await superAdmin();
    const template = await approvedTemplate(ws);

    const rows = Array.from({ length: 5 }, (_, i) => ({ name: `C ${i}`, phone: `+${newWaId()}` }));
    const imported = await http()
      .post('/contacts/import')
      .set('Cookie', ws.cookie)
      .send({ rows, group: { mode: 'new', name: `G ${randomUUID()}` }, dryRun: false });
    const groupId = imported.body.result.groupId as string;

    const created = await http()
      .post('/campaigns/whatsapp')
      .set('Cookie', ws.cookie)
      .send({ name: `Camp ${randomUUID().slice(0, 8)}`, groupId });
    const campaignId = created.body.campaign.id as string;
    await http()
      .patch(`/campaigns/${campaignId}`)
      .set('Cookie', ws.cookie)
      .send({ templateId: template.id });

    // 5 recipients against a base of 2 — refused.
    const blocked = await http().post(`/campaigns/${campaignId}/send`).set('Cookie', ws.cookie);
    expect(blocked.status).toBe(403);
    expect(blocked.body.code).toBe('outbound_message_limit_reached');

    // Admin tops up; no campaign-specific bypass, just a higher ceiling.
    await grant(admin, ws.companyId, { additionalMessages: 3, reason: 'Approved campaign burst.' });

    const allowed = await http().post(`/campaigns/${campaignId}/send`).set('Cookie', ws.cookie);
    expect(allowed.status).toBe(200);
    expect((await usageOf(ws)).used).toBe(5);
    expect(await prisma().campaignRecipient.count({ where: { campaignId } })).toBe(5);
  });

  it('10. concurrent sends still cannot exceed the increased effective limit', async () => {
    const ws = await workspace({ monthlyOutboundMessageLimit: 1 });
    const admin = await superAdmin();
    const template = await approvedTemplate(ws);

    await grant(admin, ws.companyId, { additionalMessages: 2, reason: 'Small top-up.' });
    expect((await usageOf(ws)).limit).toBe(3);

    const results = await Promise.all(
      Array.from({ length: 10 }, () => sendTemplate(ws, template.name)),
    );
    expect(results.filter((r) => r.status === 200)).toHaveLength(3);
    expect(results.filter((r) => r.status === 403)).toHaveLength(7);
    expect((await usageOf(ws)).used).toBe(3);
  });

  it('stacks multiple active grants and ignores revoked ones', async () => {
    const ws = await workspace({ monthlyOutboundMessageLimit: 10 });
    const admin = await superAdmin();

    const first = await grant(admin, ws.companyId, {
      additionalMessages: 5,
      reason: 'First top-up.',
    });
    await grant(admin, ws.companyId, { additionalMessages: 7, reason: 'Second top-up.' });
    expect((await usageOf(ws)).limit).toBe(22);

    await http()
      .post(`/admin/outbound-quota/allowance/${first.body.grant.id}/revoke`)
      .set('Cookie', admin)
      .send({});
    expect((await usageOf(ws)).limit).toBe(17);
  });

  it('the customer sees the effective limit and its breakdown, but never the admin reason', async () => {
    const ws = await workspace({ monthlyOutboundMessageLimit: 1000 });
    const admin = await superAdmin();
    await grant(admin, ws.companyId, {
      additionalMessages: 500,
      reason: 'Internal note: comped by the CEO, do not surface.',
    });

    const res = await http().get('/billing/overview').set('Cookie', ws.cookie);
    expect(res.status).toBe(200);
    expect(res.body.overview.outboundMessages).toMatchObject({
      limit: 1500,
      planLimit: 1000,
      additionalAllowance: 500,
    });
    expect(JSON.stringify(res.body)).not.toContain('comped by the CEO');
  });
});
