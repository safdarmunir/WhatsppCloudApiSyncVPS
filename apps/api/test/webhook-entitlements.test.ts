import { createHmac, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { INestApplication } from '@nestjs/common';
import { OutboundWebhookDeliveryService } from '../src/outbound-webhooks/outbound-webhook-delivery.service';
import { OutboundWebhookEventsService } from '../src/outbound-webhooks/outbound-webhook-events.service';
import { createTestApp, getPrisma, grantPlan, loginAndGetCookie, seedOrgWithUser, selectWorkspace, type PlanEntitlementOverrides } from './helpers';
import { FakeMetaGraphClient } from './fake-meta-graph-client';
import { closeWebhookQueue, deliverQueuedJobForBody, webhookQueue } from './webhook-queue-harness';
import { closeOutboundWebhookQueue, outboundWebhookQueue, WebhookReceiver } from './outbound-webhook-harness';

const META_APP_SECRET = 'test-meta-app-secret';

/**
 * Step 6 retrofit of Step 5: outbound webhooks are a plan entitlement.
 *
 * Downgrade policy under test:
 *  - configuration is never deleted or silently disabled;
 *  - while the plan excludes webhooks, no events are created and a delivery
 *    staged before the downgrade is CANCELLED when attempted (not sent);
 *  - after a downgrade to a smaller limit, only the oldest `limit` active
 *    subscriptions receive events;
 *  - upgrading resumes delivery for active subscriptions, and cancelled
 *    deliveries can be retried.
 */
describe('Outbound webhooks are gated by the plan (Step 6)', () => {
  let app: INestApplication;
  let fakeMeta: FakeMetaGraphClient;
  let receiver: WebhookReceiver;

  beforeAll(async () => {
    fakeMeta = new FakeMetaGraphClient();
    app = await createTestApp({ metaClient: fakeMeta });
    receiver = new WebhookReceiver();
    await receiver.start();
    await outboundWebhookQueue().obliterate({ force: true });
    await webhookQueue().obliterate({ force: true });
  });

  afterAll(async () => {
    await outboundWebhookQueue().obliterate({ force: true });
    await webhookQueue().obliterate({ force: true });
    await closeOutboundWebhookQueue();
    await closeWebhookQueue();
    await receiver.stop();
    await app.close();
  });

  const prisma = () => getPrisma(app);
  const http = () => request(app.getHttpServer());

  async function workspace(entitlements: PlanEntitlementOverrides = {}) {
    const member = await seedOrgWithUser(prisma(), 'COMPANY_ADMIN');
    await grantPlan(prisma(), member, entitlements);
    const cookie = await loginAndGetCookie(app, member.email);
    await selectWorkspace(app, cookie, member.organizationId, member.companyId);
    const phoneNumberId = randomUUID().replace(/\D/g, '').padEnd(15, '4').slice(0, 15);
    const wabaId = `waba${phoneNumberId}`.slice(0, 15);
    fakeMeta.registerWaba(wabaId, [phoneNumberId]);
    await http()
      .post('/whatsapp/connection/manual')
      .set('Cookie', cookie)
      .send({ phoneNumberId, wabaId, accessToken: `EAAG${'x'.repeat(40)}`, webhookVerifyToken: 'a-verify-token-value' });
    return { ...member, cookie, phoneNumberId };
  }

  function create(cookie: string, path: string) {
    return http().post('/outbound-webhooks').set('Cookie', cookie).send({ url: receiver.url(path), events: ['message.received'] });
  }

  async function inbound(ws: { phoneNumberId: string }, text: string) {
    const waId = `1555${randomUUID().replace(/\D/g, '').padEnd(9, '2').slice(0, 9)}`;
    const body = JSON.stringify({
      object: 'whatsapp_business_account',
      entry: [
        {
          id: `waba-${randomUUID()}`,
          changes: [
            {
              field: 'messages',
              value: {
                messaging_product: 'whatsapp',
                metadata: { display_phone_number: '15550000000', phone_number_id: ws.phoneNumberId },
                messages: [{ from: waId, id: `wamid.${randomUUID()}`, timestamp: `${Math.floor(Date.now() / 1000)}`, type: 'text', text: { body: text } }],
              },
            },
          ],
        },
      ],
    });
    const signature = `sha256=${createHmac('sha256', META_APP_SECRET).update(body).digest('hex')}`;
    expect((await http().post('/webhooks/meta/whatsapp').set('content-type', 'application/json').set('x-hub-signature-256', signature).send(body)).status).toBe(200);
    await deliverQueuedJobForBody(app, body);
  }

  it('blocks creating, enabling, testing and retrying webhooks on a plan without them', async () => {
    const ws = await workspace({ webhooksEnabled: false });
    const res = await create(ws.cookie, '/ent/none');
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('webhooks_not_in_plan');
    expect(await prisma().outboundWebhookSubscription.count({ where: { companyId: ws.companyId } })).toBe(0);

    for (const status of ['SUSPENDED', 'PENDING_APPROVAL'] as const) {
      await grantPlan(prisma(), ws, {}, status);
      const blocked = await create(ws.cookie, '/ent/none');
      expect(blocked.status, status).toBe(403);
    }

    // A subscription made while entitled cannot be tested or re-enabled after losing it.
    await grantPlan(prisma(), ws);
    const hook = await create(ws.cookie, '/ent/was-allowed');
    expect(hook.status).toBe(201);
    await http().patch(`/outbound-webhooks/${hook.body.webhook.id}`).set('Cookie', ws.cookie).send({ isActive: false });
    await grantPlan(prisma(), ws, { webhooksEnabled: false });
    expect((await http().post(`/outbound-webhooks/${hook.body.webhook.id}/test`).set('Cookie', ws.cookie)).body.code).toBe('webhooks_not_in_plan');
    expect((await http().patch(`/outbound-webhooks/${hook.body.webhook.id}`).set('Cookie', ws.cookie).send({ isActive: true })).body.code).toBe('webhooks_not_in_plan');
    // Tidying up stays possible.
    expect((await http().get('/outbound-webhooks').set('Cookie', ws.cookie)).status).toBe(200);
    expect((await http().patch(`/outbound-webhooks/${hook.body.webhook.id}`).set('Cookie', ws.cookie).send({ description: 'old' })).status).toBe(200);
    expect((await http().delete(`/outbound-webhooks/${hook.body.webhook.id}`).set('Cookie', ws.cookie)).status).toBe(200);
  });

  it('enforces the plan webhook subscription limit', async () => {
    const ws = await workspace({ webhookSubscriptionLimit: 2 });
    expect((await create(ws.cookie, '/ent/limit-1')).status).toBe(201);
    const second = await create(ws.cookie, '/ent/limit-2');
    expect(second.status).toBe(201);
    const third = await create(ws.cookie, '/ent/limit-3');
    expect(third.status).toBe(403);
    expect(third.body.code).toBe('webhook_subscription_limit_reached');

    // Deleting frees a slot; disabling does not (the limit counts configured webhooks).
    await http().patch(`/outbound-webhooks/${second.body.webhook.id}`).set('Cookie', ws.cookie).send({ isActive: false });
    expect((await create(ws.cookie, '/ent/limit-3')).status).toBe(403);
    await http().delete(`/outbound-webhooks/${second.body.webhook.id}`).set('Cookie', ws.cookie);
    expect((await create(ws.cookie, '/ent/limit-3')).status).toBe(201);
  });

  it('downgrade: no new events, staged deliveries cancelled, configuration kept; upgrade resumes and cancelled deliveries can be retried', async () => {
    const ws = await workspace();
    const hook = await create(ws.cookie, '/ent/downgrade');
    const hookId: string = hook.body.webhook.id;
    const deliveries = app.get(OutboundWebhookDeliveryService);

    // A delivery staged while entitled...
    await inbound(ws, 'before downgrade');
    const staged = await prisma().outboundWebhookDelivery.findFirstOrThrow({ where: { subscriptionId: hookId } });
    expect(staged.status).toBe('PENDING');

    // ...is cancelled, not sent, if the plan loses webhooks before it is attempted.
    await grantPlan(prisma(), ws, { webhooksEnabled: false });
    expect(await deliveries.attempt(staged.id)).toBe('cancelled');
    const cancelled = await prisma().outboundWebhookDelivery.findUniqueOrThrow({ where: { id: staged.id } });
    expect(cancelled.lastError).toBe('Webhooks are not included in this workspace’s current plan.');
    expect(receiver.at('/ent/downgrade')).toHaveLength(0);

    // While downgraded, new messages create no events at all; configuration is untouched.
    await inbound(ws, 'during downgrade');
    expect(await prisma().outboundWebhookEvent.count({ where: { companyId: ws.companyId } })).toBe(1);
    const kept = await http().get(`/outbound-webhooks/${hookId}`).set('Cookie', ws.cookie);
    expect(kept.body.webhook).toMatchObject({ id: hookId, isActive: true, events: ['message.received'] });

    // Retrying needs the entitlement.
    expect((await http().post(`/outbound-webhook-deliveries/${staged.id}/retry`).set('Cookie', ws.cookie)).body.code).toBe('webhooks_not_in_plan');

    // Upgrade: new events flow again, and the cancelled delivery can be retried.
    await grantPlan(prisma(), ws);
    await inbound(ws, 'after upgrade');
    const fresh = await prisma().outboundWebhookDelivery.findFirstOrThrow({ where: { subscriptionId: hookId, status: 'PENDING' } });
    expect(await deliveries.attempt(fresh.id)).toBe('delivered');
    expect((await http().post(`/outbound-webhook-deliveries/${staged.id}/retry`).set('Cookie', ws.cookie)).status).toBe(202);
    expect(await deliveries.attempt(staged.id)).toBe('delivered');
    const texts = receiver.at('/ent/downgrade').map((r) => JSON.parse(r.rawBody).data.message.text).sort();
    expect(texts).toEqual(['after upgrade', 'before downgrade']);
  });

  it('after a downgrade to a smaller limit, only the oldest active subscriptions receive events', async () => {
    const ws = await workspace({ webhookSubscriptionLimit: 5 });
    const ids: string[] = [];
    for (const path of ['/ent/oldest-1', '/ent/oldest-2', '/ent/oldest-3']) {
      ids.push((await create(ws.cookie, path)).body.webhook.id);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await grantPlan(prisma(), ws, { webhookSubscriptionLimit: 2 });
    await inbound(ws, 'limited');
    const recipients = (await prisma().outboundWebhookDelivery.findMany({ where: { companyId: ws.companyId } })).map((d) => d.subscriptionId);
    expect(recipients.sort()).toEqual([ids[0], ids[1]].sort());
    // The third keeps its configuration.
    expect((await prisma().outboundWebhookSubscription.findUniqueOrThrow({ where: { id: ids[2]! } })).isActive).toBe(true);
  });

  it('a suspended workspace emits nothing, even with an entitled plan', async () => {
    const ws = await workspace();
    await create(ws.cookie, '/ent/suspended');
    await grantPlan(prisma(), ws, {}, 'SUSPENDED');
    const events = app.get(OutboundWebhookEventsService);
    const staged = await prisma().$transaction((tx) =>
      events.stage(tx, {
        organizationId: ws.organizationId,
        companyId: ws.companyId,
        type: 'message.received',
        idempotencyKey: `test:${randomUUID()}`,
        data: async () => ({}),
      }),
    );
    expect(staged).toEqual({ eventId: null, deliveryIds: [] });
  });
});
