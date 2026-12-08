import { createHmac, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { INestApplication } from '@nestjs/common';
import { API_KEY_SCOPES } from '@cloudvision/shared';
import { RateLimitGuard } from '../src/common/rate-limit.guard';
import { OutboundMessageQuotaService } from '../src/entitlements/outbound-message-quota.service';
import {
  createTestApp,
  getPrisma,
  grantPlan,
  loginAndGetCookie,
  seedOrgWithUser,
  selectWorkspace,
  type PlanEntitlementOverrides,
} from './helpers';
import { FakeMetaGraphClient } from './fake-meta-graph-client';
import { callProcessEndpoint, closeWebhookQueue, eventIdForBody } from './webhook-queue-harness';

const META_APP_SECRET = 'test-meta-app-secret';
const ALL_SCOPES = [...API_KEY_SCOPES];
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

function signMeta(body: string): string {
  return `sha256=${createHmac('sha256', META_APP_SECRET).update(body).digest('hex')}`;
}

function newWaId(): string {
  return `9230${randomUUID().replace(/\D/g, '').padEnd(8, '5').slice(0, 8)}`;
}

function inboundBody(phoneNumberId: string, waId: string, text: string): string {
  return JSON.stringify({
    object: 'whatsapp_business_account',
    entry: [
      {
        id: `waba-${randomUUID()}`,
        changes: [
          {
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              metadata: { display_phone_number: '15550000000', phone_number_id: phoneNumberId },
              contacts: [{ profile: { name: 'Quota Customer' }, wa_id: waId }],
              messages: [
                {
                  from: waId,
                  id: `wamid.${randomUUID()}`,
                  timestamp: `${Math.floor(Date.now() / 1000)}`,
                  type: 'text',
                  text: { body: text },
                },
              ],
            },
          },
        ],
      },
    ],
  });
}

function statusBody(phoneNumberId: string, metaMessageId: string, status: string): string {
  return JSON.stringify({
    object: 'whatsapp_business_account',
    entry: [
      {
        id: `waba-${randomUUID()}`,
        changes: [
          {
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              metadata: { display_phone_number: '15550000000', phone_number_id: phoneNumberId },
              statuses: [
                {
                  id: metaMessageId,
                  status,
                  timestamp: `${Math.floor(Date.now() / 1000)}`,
                  recipient_id: '923001234567',
                },
              ],
            },
          },
        ],
      },
    ],
  });
}

interface Workspace {
  userId: string;
  organizationId: string;
  companyId: string;
  cookie: string;
  phoneNumberId: string;
  connectionId: string;
}

/**
 * Plan.monthlyOutboundMessageLimit, enforced as a durable monthly
 * reservation (see OutboundMessageQuotaService).
 *
 * The invariants under test: one logical send costs exactly one unit, a
 * refused send costs nothing, a retry costs nothing extra, and no amount of
 * concurrency — direct or campaign — can exceed the plan.
 */
describe('Outbound message monthly quota', () => {
  let app: INestApplication;
  let fakeMeta: FakeMetaGraphClient;

  beforeAll(async () => {
    fakeMeta = new FakeMetaGraphClient();
    app = await createTestApp({ metaClient: fakeMeta });
  });

  afterAll(async () => {
    await closeWebhookQueue();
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
    if (res.status !== 200)
      throw new Error(`connect failed: ${res.status} ${JSON.stringify(res.body)}`);
    const connection = await prisma().whatsAppConnection.findFirstOrThrow({
      where: { companyId: member.companyId },
    });
    return { ...member, cookie, phoneNumberId, connectionId: connection.id };
  }

  /** Stores an inbound message through the real webhook path (opens the 24h window). */
  async function inbound(ws: Workspace, waId: string, text = 'hello'): Promise<void> {
    const body = inboundBody(ws.phoneNumberId, waId, text);
    const res = await http()
      .post('/webhooks/meta/whatsapp')
      .set('content-type', 'application/json')
      .set('x-hub-signature-256', signMeta(body))
      .send(body);
    expect(res.status).toBe(200);
    const eventId = await eventIdForBody(app, body);
    expect(eventId).not.toBeNull();
    expect(await callProcessEndpoint(app, eventId!)).toBe('processed');
  }

  const used = async (ws: Workspace) => (await quota().usage(ws.organizationId, ws.companyId)).used;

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

  const sendTemplate = (ws: Workspace, name: string, to: string, clientRequestId?: string) =>
    http()
      .post('/templates/send')
      .set('Cookie', ws.cookie)
      .send({
        to: `+${to}`,
        templateName: name,
        language: 'en_US',
        ...(clientRequestId ? { clientRequestId } : {}),
      });

  const reply = (ws: Workspace, conversationId: string, body = 'hi') =>
    http()
      .post(`/inbox/conversations/${conversationId}/reply`)
      .set('Cookie', ws.cookie)
      .send({ body });

  async function conversationFor(ws: Workspace, waId: string): Promise<string> {
    await inbound(ws, waId);
    const contact = await prisma().contact.findUniqueOrThrow({
      where: {
        organizationId_companyId_waId: {
          organizationId: ws.organizationId,
          companyId: ws.companyId,
          waId,
        },
      },
    });
    const conversation = await prisma().conversation.findUniqueOrThrow({
      where: {
        organizationId_companyId_contactId: {
          organizationId: ws.organizationId,
          companyId: ws.companyId,
          contactId: contact.id,
        },
      },
    });
    return conversation.id;
  }

  async function apiKeyFor(ws: Workspace): Promise<string> {
    const res = await http()
      .post('/api-keys')
      .set('Cookie', ws.cookie)
      .send({ name: `key-${randomUUID().slice(0, 6)}`, scopes: ALL_SCOPES });
    expect(res.status).toBe(201);
    return res.body.key as string;
  }

  // --- direct sends ----------------------------------------------------------

  describe('direct sends', () => {
    it('1/2/3. sends succeed below and exactly at the limit, then the next one is 403', async () => {
      const ws = await workspace({ monthlyOutboundMessageLimit: 2 });
      const conversationId = await conversationFor(ws, newWaId());

      expect((await reply(ws, conversationId, 'one')).status).toBe(200);
      expect(await used(ws)).toBe(1);

      expect((await reply(ws, conversationId, 'two')).status).toBe(200);
      expect(await used(ws)).toBe(2);

      const denied = await reply(ws, conversationId, 'three');
      expect(denied.status).toBe(403);
      expect(denied.body.code).toBe('outbound_message_limit_reached');
      expect(denied.body.details).toMatchObject({ limit: 2, used: 2, remaining: 0, requested: 1 });
      expect(denied.body.details.resetAt).toBeTruthy();
      expect(await used(ws)).toBe(2);
    });

    it('4. an inbox media send counts exactly once', async () => {
      const ws = await workspace({ monthlyOutboundMessageLimit: 10 });
      const conversationId = await conversationFor(ws, newWaId());

      const res = await http()
        .post(`/inbox/conversations/${conversationId}/image`)
        .set('Cookie', ws.cookie)
        .attach('file', PNG, { filename: 'a.png', contentType: 'image/png' });
      expect([200, 201]).toContain(res.status);
      expect(await used(ws)).toBe(1);
    });

    it('5. a template send counts exactly once', async () => {
      const ws = await workspace({ monthlyOutboundMessageLimit: 10 });
      const template = await approvedTemplate(ws);
      expect((await sendTemplate(ws, template.name, newWaId())).status).toBe(200);
      expect(await used(ws)).toBe(1);
    });

    it('6. a public API text send counts exactly once', async () => {
      const ws = await workspace({ monthlyOutboundMessageLimit: 10 });
      const key = await apiKeyFor(ws);
      const waId = newWaId();
      await inbound(ws, waId); // open the window so a text send is allowed

      const res = await http()
        .post('/v1/messages/text')
        .set('authorization', `Bearer ${key}`)
        .send({ to: `+${waId}`, text: 'hello from the API' });
      expect([200, 201]).toContain(res.status);
      expect(await used(ws)).toBe(1);
    });

    it('7. a public API template send counts exactly once', async () => {
      const ws = await workspace({ monthlyOutboundMessageLimit: 10 });
      const key = await apiKeyFor(ws);
      const template = await approvedTemplate(ws);

      const res = await http()
        .post('/v1/messages/template')
        .set('authorization', `Bearer ${key}`)
        .send({ to: `+${newWaId()}`, templateId: template.id });
      expect([200, 201]).toContain(res.status);
      expect(await used(ws)).toBe(1);
    });

    it('the public API reports the limit as itself, never as a window/template/contact error', async () => {
      const ws = await workspace({ monthlyOutboundMessageLimit: 1 });
      const key = await apiKeyFor(ws);
      const template = await approvedTemplate(ws);
      await sendTemplate(ws, template.name, newWaId()); // consume the only unit

      const res = await http()
        .post('/v1/messages/template')
        .set('authorization', `Bearer ${key}`)
        .send({ to: `+${newWaId()}`, templateId: template.id });

      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('outbound_message_limit_reached');
    });
  });

  // --- things that must consume nothing ---------------------------------------

  describe('non-counting paths', () => {
    it('8. an inbound message consumes zero', async () => {
      const ws = await workspace({ monthlyOutboundMessageLimit: 5 });
      await inbound(ws, newWaId());
      await inbound(ws, newWaId());
      expect(await used(ws)).toBe(0);
    });

    it('9. a validation failure consumes zero', async () => {
      const ws = await workspace({ monthlyOutboundMessageLimit: 5 });
      const conversationId = await conversationFor(ws, newWaId());

      expect((await reply(ws, conversationId, '')).status).toBe(400);
      // Unknown template — rejected before any reservation.
      expect((await sendTemplate(ws, 'no_such_template', newWaId())).status).toBe(404);
      expect(await used(ws)).toBe(0);
    });

    it('10. a customer-service-window rejection consumes zero', async () => {
      const ws = await workspace({ monthlyOutboundMessageLimit: 5 });
      const res = await http()
        .post('/inbox/messages')
        .set('Cookie', ws.cookie)
        .send({ to: `+${newWaId()}`, body: 'no window open' });
      expect(res.status).toBe(403);
      expect(res.body.code).not.toBe('outbound_message_limit_reached');
      expect(await used(ws)).toBe(0);
    });

    it('11. a contact-quota rejection consumes zero', async () => {
      const ws = await workspace({ monthlyOutboundMessageLimit: 50, contactLimit: 1 });
      const template = await approvedTemplate(ws);
      await prisma().contact.create({
        data: { organizationId: ws.organizationId, companyId: ws.companyId, waId: newWaId() },
      });

      const res = await sendTemplate(ws, template.name, newWaId());
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('contact_limit_reached');
      expect(await used(ws)).toBe(0);
    });

    it('12. Meta delivery status callbacks consume zero', async () => {
      const ws = await workspace({ monthlyOutboundMessageLimit: 10 });
      const template = await approvedTemplate(ws);
      await sendTemplate(ws, template.name, newWaId());
      expect(await used(ws)).toBe(1);

      const message = await prisma().message.findFirstOrThrow({
        where: { companyId: ws.companyId, direction: 'OUTBOUND' },
      });
      for (const status of ['sent', 'delivered', 'read']) {
        const body = statusBody(ws.phoneNumberId, message.metaMessageId!, status);
        const res = await http()
          .post('/webhooks/meta/whatsapp')
          .set('content-type', 'application/json')
          .set('x-hub-signature-256', signMeta(body))
          .send(body);
        expect(res.status).toBe(200);
        const eventId = await eventIdForBody(app, body);
        if (eventId) await callProcessEndpoint(app, eventId);
      }
      expect(await used(ws)).toBe(1);
    });
  });

  // --- retries and idempotency --------------------------------------------------

  describe('retries and idempotency', () => {
    it('13. a public API idempotent retry consumes exactly once', async () => {
      const ws = await workspace({ monthlyOutboundMessageLimit: 10 });
      const key = await apiKeyFor(ws);
      const template = await approvedTemplate(ws);
      const to = `+${newWaId()}`;
      const idem = `idem-${randomUUID()}`;

      const first = await http()
        .post('/v1/messages/template')
        .set('authorization', `Bearer ${key}`)
        .set('idempotency-key', idem)
        .send({ to, templateId: template.id });
      const second = await http()
        .post('/v1/messages/template')
        .set('authorization', `Bearer ${key}`)
        .set('idempotency-key', idem)
        .send({ to, templateId: template.id });

      expect([200, 201]).toContain(first.status);
      expect([200, 201]).toContain(second.status);
      // /v1 wraps the message as { data }, and flags a replay in a header.
      expect(second.body.data.id).toBe(first.body.data.id);
      expect(second.headers['idempotent-replayed']).toBe('true');
      expect(await used(ws)).toBe(1);
    });

    it('16. a repeated clientRequestId on a session send consumes exactly once', async () => {
      const ws = await workspace({ monthlyOutboundMessageLimit: 10 });
      const template = await approvedTemplate(ws);
      const to = newWaId();
      const clientRequestId = randomUUID();

      const first = await sendTemplate(ws, template.name, to, clientRequestId);
      const second = await sendTemplate(ws, template.name, to, clientRequestId);
      expect(first.status).toBe(200);
      expect(second.status).toBe(200);
      expect(second.body.message.id).toBe(first.body.message.id);
      expect(await used(ws)).toBe(1);
    });

    it('15. a Meta failure after admission does not consume again, and is not refunded', async () => {
      const ws = await workspace({ monthlyOutboundMessageLimit: 10 });
      const template = await approvedTemplate(ws);
      const original = fakeMeta.sendTemplateMessage.bind(fakeMeta);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (fakeMeta as any).sendTemplateMessage = async () => {
        throw new Error('Meta rejected this message.');
      };
      try {
        await sendTemplate(ws, template.name, newWaId());
      } finally {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (fakeMeta as any).sendTemplateMessage = original;
      }

      // The send was admitted and attempted, so it stays counted exactly once.
      expect(await used(ws)).toBe(1);
    });
  });

  // --- campaigns -----------------------------------------------------------------

  describe('campaigns', () => {
    async function groupWith(ws: Workspace, count: number): Promise<string> {
      const rows = Array.from({ length: count }, (_, i) => ({
        name: `C ${i}`,
        phone: `+${newWaId()}`,
      }));
      const res = await http()
        .post('/contacts/import')
        .set('Cookie', ws.cookie)
        .send({ rows, group: { mode: 'new', name: `G ${randomUUID()}` }, dryRun: false });
      expect(res.status).toBe(200);
      return res.body.result.groupId as string;
    }

    async function draft(ws: Workspace, groupId: string, templateId: string): Promise<string> {
      const created = await http()
        .post('/campaigns/whatsapp')
        .set('Cookie', ws.cookie)
        .send({ name: `Camp ${randomUUID().slice(0, 8)}`, groupId });
      expect(created.status).toBe(201);
      const id = created.body.campaign.id as string;
      await http().patch(`/campaigns/${id}`).set('Cookie', ws.cookie).send({ templateId });
      return id;
    }

    it('17 + 18. a campaign reserves recipient-sized capacity and one exactly fitting succeeds', async () => {
      const ws = await workspace({ monthlyOutboundMessageLimit: 3, contactLimit: 1000 });
      const template = await approvedTemplate(ws);
      const campaignId = await draft(ws, await groupWith(ws, 3), template.id);

      const res = await http().post(`/campaigns/${campaignId}/send`).set('Cookie', ws.cookie);
      expect(res.status).toBe(200);
      expect(await used(ws)).toBe(3);

      // And the allowance is now genuinely exhausted for direct sends too.
      const conversationId = await conversationFor(ws, newWaId());
      expect((await reply(ws, conversationId)).status).toBe(403);
    });

    it('19. a campaign exceeding the remaining allowance is rejected before any recipient exists', async () => {
      const ws = await workspace({ monthlyOutboundMessageLimit: 5, contactLimit: 1000 });
      const template = await approvedTemplate(ws);
      const campaignId = await draft(ws, await groupWith(ws, 8), template.id);

      const res = await http().post(`/campaigns/${campaignId}/send`).set('Cookie', ws.cookie);
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('outbound_message_limit_reached');
      expect(res.body.details).toMatchObject({ limit: 5, remaining: 5, requested: 8 });
      expect(String(res.body.message)).toContain('8');

      // All-or-nothing: nothing was reserved and nothing was queued.
      expect(await used(ws)).toBe(0);
      expect(await prisma().campaignRecipient.count({ where: { campaignId } })).toBe(0);
    });

    it('20. a direct send racing a campaign launch cannot overshoot the plan', async () => {
      const ws = await workspace({ monthlyOutboundMessageLimit: 5, contactLimit: 1000 });
      const template = await approvedTemplate(ws);
      const campaignId = await draft(ws, await groupWith(ws, 5), template.id);
      const conversationId = await conversationFor(ws, newWaId());

      const [campaignRes, directRes] = await Promise.all([
        http().post(`/campaigns/${campaignId}/send`).set('Cookie', ws.cookie),
        reply(ws, conversationId, 'racing the campaign'),
      ]);

      // Exactly one of them can fit the last 5 units; both succeeding would
      // mean 6 admitted against a limit of 5.
      const succeeded = [campaignRes.status, directRes.status].filter((s) => s === 200).length;
      expect(succeeded).toBeGreaterThanOrEqual(1);
      expect(await used(ws)).toBeLessThanOrEqual(5);
      if (campaignRes.status === 200) expect(directRes.status).toBe(403);
    });

    it('21. dispatch and retry reuse the launch reservation instead of consuming again', async () => {
      const ws = await workspace({ monthlyOutboundMessageLimit: 4, contactLimit: 1000 });
      const template = await approvedTemplate(ws);
      const campaignId = await draft(ws, await groupWith(ws, 2), template.id);
      expect(
        (await http().post(`/campaigns/${campaignId}/send`).set('Cookie', ws.cookie)).status,
      ).toBe(200);
      expect(await used(ws)).toBe(2);

      // Force both recipients to FAILED, then run the operator retry: the
      // capacity was already paid for at launch.
      await prisma().campaignRecipient.updateMany({
        where: { campaignId },
        data: { status: 'FAILED', failureReason: 'test', failedAt: new Date() },
      });
      await prisma().campaign.update({ where: { id: campaignId }, data: { status: 'COMPLETED' } });

      const retry = await http()
        .post(`/campaigns/${campaignId}/retry-failed`)
        .set('Cookie', ws.cookie);
      expect(retry.status).toBe(200);
      expect(await used(ws)).toBe(2);
    });
  });

  // --- concurrency ----------------------------------------------------------------

  describe('concurrency', () => {
    it('22. two concurrent sends competing for the final slot: exactly one wins', async () => {
      const ws = await workspace({ monthlyOutboundMessageLimit: 1 });
      const template = await approvedTemplate(ws);

      const results = await Promise.all([
        sendTemplate(ws, template.name, newWaId()),
        sendTemplate(ws, template.name, newWaId()),
      ]);
      expect(results.filter((r) => r.status === 200)).toHaveLength(1);
      expect(results.filter((r) => r.status === 403)).toHaveLength(1);
      expect(await used(ws)).toBe(1);
    });

    it('23. many concurrent sends never exceed the plan limit', async () => {
      const ws = await workspace({ monthlyOutboundMessageLimit: 4 });
      const template = await approvedTemplate(ws);

      const results = await Promise.all(
        Array.from({ length: 12 }, () => sendTemplate(ws, template.name, newWaId())),
      );
      expect(results.filter((r) => r.status === 200)).toHaveLength(4);
      expect(results.filter((r) => r.status === 403)).toHaveLength(8);
      expect(await used(ws)).toBe(4);

      const outbound = await prisma().message.count({
        where: { companyId: ws.companyId, direction: 'OUTBOUND' },
      });
      expect(outbound).toBe(4);
    });
  });

  // --- month, tenancy and plan changes ---------------------------------------------

  describe('period, tenancy and plan changes', () => {
    it('24. usage is per calendar month and next month starts clean', async () => {
      const ws = await workspace({ monthlyOutboundMessageLimit: 2 });
      const template = await approvedTemplate(ws);
      await sendTemplate(ws, template.name, newWaId());
      await sendTemplate(ws, template.name, newWaId());
      expect(await used(ws)).toBe(2);

      // Same workspace, next UTC month: a fresh period row, so full allowance.
      const nextMonth = new Date(
        Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() + 1, 15),
      );
      const next = await quota().usage(ws.organizationId, ws.companyId, nextMonth);
      expect(next.used).toBe(0);
      expect(next.remaining).toBe(2);
      await expect(
        quota().reserve(ws.organizationId, ws.companyId, 2, nextMonth),
      ).resolves.toBeUndefined();
      // …and this month is untouched by that.
      expect(await used(ws)).toBe(2);
    });

    it('resetAt is the first instant of next month, UTC', async () => {
      const ws = await workspace({ monthlyOutboundMessageLimit: 5 });
      const usage = await quota().usage(
        ws.organizationId,
        ws.companyId,
        new Date(Date.UTC(2026, 8, 19)),
      );
      expect(usage.resetAt).toBe('2026-10-01T00:00:00.000Z');
    });

    it('25. one workspace’s usage never affects another', async () => {
      const a = await workspace({ monthlyOutboundMessageLimit: 1 });
      const b = await workspace({ monthlyOutboundMessageLimit: 1 });
      const templateA = await approvedTemplate(a);
      const templateB = await approvedTemplate(b);

      expect((await sendTemplate(a, templateA.name, newWaId())).status).toBe(200);
      expect(await used(a)).toBe(1);
      expect(await used(b)).toBe(0);

      // B still has its own full allowance.
      expect((await sendTemplate(b, templateB.name, newWaId())).status).toBe(200);
      expect((await sendTemplate(a, templateA.name, newWaId())).status).toBe(403);
    });

    it('26. a plan upgrade frees capacity immediately', async () => {
      const ws = await workspace({ monthlyOutboundMessageLimit: 1 });
      const template = await approvedTemplate(ws);
      await sendTemplate(ws, template.name, newWaId());
      expect((await sendTemplate(ws, template.name, newWaId())).status).toBe(403);

      const bigger = await prisma().plan.create({
        data: {
          name: 'Bigger',
          code: `bigger-${randomUUID()}`,
          monthlyPrice: '0',
          yearlyPrice: '0',
          teamMemberLimit: 10,
          whatsappNumberLimit: 1,
          contactLimit: 1000,
          monthlyOutboundMessageLimit: 10,
          campaignLimit: 10,
          automationLimit: 0,
          maxRecipientsPerCampaign: 1000,
          monthlyWhatsappCampaignSends: 100,
          monthlyEmailCampaignSends: 0,
          maxEmailSenders: 0,
          isActive: false,
        },
      });
      await prisma().workspaceSubscription.update({
        where: {
          organizationId_companyId: { organizationId: ws.organizationId, companyId: ws.companyId },
        },
        data: { planId: bigger.id },
      });

      const usage = await quota().usage(ws.organizationId, ws.companyId);
      expect(usage.limit).toBe(10);
      expect(usage.remaining).toBe(9);
      expect((await sendTemplate(ws, template.name, newWaId())).status).toBe(200);
    });

    it('27. a downgrade below current usage clamps remaining to 0 and blocks further sends', async () => {
      const ws = await workspace({ monthlyOutboundMessageLimit: 5 });
      const template = await approvedTemplate(ws);
      for (let i = 0; i < 3; i += 1) await sendTemplate(ws, template.name, newWaId());
      expect(await used(ws)).toBe(3);

      const smaller = await prisma().plan.create({
        data: {
          name: 'Smaller',
          code: `smaller-${randomUUID()}`,
          monthlyPrice: '0',
          yearlyPrice: '0',
          teamMemberLimit: 10,
          whatsappNumberLimit: 1,
          contactLimit: 1000,
          monthlyOutboundMessageLimit: 1,
          campaignLimit: 10,
          automationLimit: 0,
          maxRecipientsPerCampaign: 1000,
          monthlyWhatsappCampaignSends: 100,
          monthlyEmailCampaignSends: 0,
          maxEmailSenders: 0,
          isActive: false,
        },
      });
      await prisma().workspaceSubscription.update({
        where: {
          organizationId_companyId: { organizationId: ws.organizationId, companyId: ws.companyId },
        },
        data: { planId: smaller.id },
      });

      const usage = await quota().usage(ws.organizationId, ws.companyId);
      expect(usage.limit).toBe(1);
      expect(usage.used).toBe(3);
      expect(usage.remaining).toBe(0); // never negative
      expect((await sendTemplate(ws, template.name, newWaId())).status).toBe(403);
    });

    it('28. a workspace with no subscription row is unlimited (project convention)', async () => {
      const member = await seedOrgWithUser(prisma(), 'COMPANY_ADMIN');
      const cookie = await loginAndGetCookie(app, member.email);
      await selectWorkspace(app, cookie, member.organizationId, member.companyId);

      const usage = await quota().usage(member.organizationId, member.companyId);
      expect(usage.limit).toBeNull();
      expect(usage.remaining).toBeNull();
      await expect(
        quota().reserve(member.organizationId, member.companyId, 10_000),
      ).resolves.toBeUndefined();
    });

    it('an over-limit workspace still receives inbound messages and can read its data', async () => {
      const ws = await workspace({ monthlyOutboundMessageLimit: 1 });
      const template = await approvedTemplate(ws);
      await sendTemplate(ws, template.name, newWaId());
      expect((await sendTemplate(ws, template.name, newWaId())).status).toBe(403);

      // Inbound is never blocked by an outbound allowance.
      const waId = newWaId();
      await inbound(ws, waId, 'I can still reach you');
      expect(
        await prisma().contact.findUnique({
          where: {
            organizationId_companyId_waId: {
              organizationId: ws.organizationId,
              companyId: ws.companyId,
              waId,
            },
          },
        }),
      ).not.toBeNull();

      expect((await http().get('/contacts').set('Cookie', ws.cookie)).status).toBe(200);
      expect((await http().get('/inbox/conversations').set('Cookie', ws.cookie)).status).toBe(200);
      expect((await http().get('/templates').set('Cookie', ws.cookie)).status).toBe(200);
    });

    it('exposes limit/used/remaining/resetAt on the billing overview', async () => {
      const ws = await workspace({ monthlyOutboundMessageLimit: 10 });
      const template = await approvedTemplate(ws);
      await sendTemplate(ws, template.name, newWaId());

      const res = await http().get('/billing/overview').set('Cookie', ws.cookie);
      expect(res.status).toBe(200);
      expect(res.body.overview.outboundMessages).toMatchObject({
        limit: 10,
        used: 1,
        remaining: 9,
      });
      expect(res.body.overview.outboundMessages.resetAt).toMatch(/^\d{4}-\d{2}-01T00:00:00\.000Z$/);
    });
  });
});
