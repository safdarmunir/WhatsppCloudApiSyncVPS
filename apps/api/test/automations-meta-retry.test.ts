import { createHmac, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { INestApplication } from '@nestjs/common';
import { API_KEY_SCOPES, type AutomationGraph } from '@cloudvision/shared';
import { createTestApp, getPrisma, grantPlan, loginAndGetCookie, seedOrgWithUser, selectWorkspace } from './helpers';
import { FakeMetaGraphClient } from './fake-meta-graph-client';
import { MetaApiError } from '../src/whatsapp/meta-graph-client';
import { AUTOMATION_STEP_MAX_ATTEMPTS } from '../src/automations/automation-engine.service';
import { closeWebhookQueue, deliverQueuedJobForBody, webhookQueue } from './webhook-queue-harness';
import {
  automationQueue,
  closeAutomationQueue,
  deliverNextStep,
  linearGraph,
  sendTemplateNode,
  sendTextNode,
} from './automation-harness';

const META_APP_SECRET = 'test-meta-app-secret';
const ACCESS_TOKEN = `EAAG${'x'.repeat(40)}`;

/**
 * Meta's retry classification across the send-service boundary.
 *
 * A Meta 429/408/5xx is Meta being momentarily unavailable, not a rejected
 * message — an automation step must treat it as transient and try again,
 * while an ordinary 4xx stays permanent. The classification itself comes from
 * the shared `isRetryableMetaError`; these tests prove it survives
 * InboxService/TemplatesService and reaches the engine, that the HTTP
 * contracts are unchanged, and that a retry neither duplicates the message
 * nor double-charges quota.
 */
describe('Automations — Meta transient failures', () => {
  let app: INestApplication;
  let fakeMeta: RetryingFakeMeta;

  /** A Meta double whose next N send calls fail with a chosen status. */
  class RetryingFakeMeta extends FakeMetaGraphClient {
    public failuresRemaining = 0;
    public failureStatus = 429;
    public textSendCalls = 0;
    public templateSendCalls = 0;

    public override async sendTextMessage(): Promise<{ metaMessageId: string }> {
      this.textSendCalls += 1;
      if (this.failuresRemaining > 0) {
        this.failuresRemaining -= 1;
        throw new MetaApiError('Too many requests. Please retry later.', this.failureStatus);
      }
      return { metaMessageId: `wamid.fake-${randomUUID()}` };
    }

    public override async sendTemplateMessage(): Promise<{ metaMessageId: string }> {
      this.templateSendCalls += 1;
      if (this.failuresRemaining > 0) {
        this.failuresRemaining -= 1;
        throw new MetaApiError('Too many requests. Please retry later.', this.failureStatus);
      }
      return { metaMessageId: `wamid.fake-${randomUUID()}` };
    }
  }

  beforeAll(async () => {
    fakeMeta = new RetryingFakeMeta();
    app = await createTestApp({ metaClient: fakeMeta });
  });

  afterEach(async () => {
    fakeMeta.failuresRemaining = 0;
    fakeMeta.failureStatus = 429;
    await automationQueue().obliterate({ force: true });
  });

  afterAll(async () => {
    await automationQueue().obliterate({ force: true });
    await webhookQueue().obliterate({ force: true });
    await closeAutomationQueue();
    await closeWebhookQueue();
    await app.close();
  });

  const prisma = () => getPrisma(app);
  const http = () => request(app.getHttpServer());

  interface Workspace {
    organizationId: string;
    companyId: string;
    cookie: string;
    phoneNumberId: string;
  }

  function signMeta(body: string): string {
    return `sha256=${createHmac('sha256', META_APP_SECRET).update(body).digest('hex')}`;
  }

  function inboundBody(phoneNumberId: string, text: string, waId: string): string {
    return JSON.stringify({
      object: 'whatsapp_business_account',
      entry: [
        {
          id: 'waba-retry',
          changes: [
            {
              field: 'messages',
              value: {
                messaging_product: 'whatsapp',
                metadata: { display_phone_number: '15550000000', phone_number_id: phoneNumberId },
                contacts: [{ profile: { name: 'Retry Tester' }, wa_id: waId }],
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

  async function connectedWorkspace(): Promise<Workspace> {
    const member = await seedOrgWithUser(prisma(), 'COMPANY_ADMIN');
    await grantPlan(prisma(), member, { automationLimit: 5 });
    const cookie = await loginAndGetCookie(app, member.email);
    await selectWorkspace(app, cookie, member.organizationId, member.companyId);
    const phoneNumberId = randomUUID().replace(/\D/g, '').padEnd(15, '3').slice(0, 15);
    const wabaId = `waba${phoneNumberId}`.slice(0, 15);
    fakeMeta.registerWaba(wabaId, [phoneNumberId]);
    const res = await http()
      .post('/whatsapp/connection/manual')
      .set('Cookie', cookie)
      .send({ phoneNumberId, wabaId, accessToken: ACCESS_TOKEN, webhookVerifyToken: 'a-verify-token-value' });
    if (res.status !== 200) throw new Error(`connect failed: ${res.status} ${JSON.stringify(res.body)}`);
    return { ...member, cookie, phoneNumberId };
  }

  async function activate(ws: Workspace, graph: AutomationGraph): Promise<string> {
    const created = await http()
      .post('/automations')
      .set('Cookie', ws.cookie)
      .send({ name: `Retry ${randomUUID().slice(0, 6)}`, graph });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const id = created.body.automation.id as string;
    const activated = await http().post(`/automations/${id}/activate`).set('Cookie', ws.cookie).send();
    expect(activated.status, JSON.stringify(activated.body)).toBe(200);
    return id;
  }

  async function receiveInbound(ws: Workspace, text: string): Promise<void> {
    const body = inboundBody(ws.phoneNumberId, text, `1555${randomUUID().replace(/\D/g, '').padEnd(9, '2').slice(0, 9)}`);
    const res = await http()
      .post('/webhooks/meta/whatsapp')
      .set('content-type', 'application/json')
      .set('x-hub-signature-256', signMeta(body))
      .send(body);
    expect(res.status).toBe(200);
    await deliverQueuedJobForBody(app, body);
  }

  const runOf = (automationId: string) =>
    prisma().automationRun.findFirstOrThrow({ where: { automationId }, orderBy: { startedAt: 'desc' } });

  const outbound = (ws: Workspace) =>
    prisma().message.findMany({ where: { companyId: ws.companyId, direction: 'OUTBOUND' }, orderBy: { createdAt: 'asc' } });

  const quotaUsed = async (ws: Workspace): Promise<number> =>
    (await prisma().outboundMessageUsagePeriod.findFirst({ where: { companyId: ws.companyId } }))?.reservedCount ?? 0;

  /** Makes a WAITING run due immediately, so a scheduled retry can be delivered. */
  const makeDue = (runId: string) =>
    prisma().automationRun.update({ where: { id: runId }, data: { resumeAt: new Date(Date.now() - 1000) } });

  async function seedAutomationRun(status: number, graph: AutomationGraph, failures = 1) {
    const ws = await connectedWorkspace();
    const automationId = await activate(ws, graph);
    await receiveInbound(ws, 'what is the price?');
    fakeMeta.failureStatus = status;
    fakeMeta.failuresRemaining = failures;
    return { ws, automationId, run: await runOf(automationId) };
  }

  // --- 1-4: transient statuses --------------------------------------------

  it.each([429, 408, 500, 502, 503])('treats a Meta %i on Send Text as transient', async (status) => {
    const { ws, run } = await seedAutomationRun(status, linearGraph(sendTextNode('reply', 'Retryable send.')));

    expect(await deliverNextStep(app, run.id, { ignoreDelay: true })).toBe('retrying');
    const waiting = await prisma().automationRun.findUniqueOrThrow({ where: { id: run.id } });
    expect(waiting.status).toBe('WAITING');
    const step = await prisma().automationStepRun.findFirstOrThrow({ where: { automationRunId: run.id } });
    expect(step.errorCode).toBe('meta_unavailable');
    expect(step.status).toBe('RUNNING');
    // The failed attempt handed its reservation back.
    expect(await quotaUsed(ws)).toBe(0);
  });

  it('treats a Meta 429 on Send Template as transient', async () => {
    const ws = await connectedWorkspace();
    const connection = await prisma().whatsAppConnection.findFirstOrThrow({ where: { companyId: ws.companyId } });
    const template = await prisma().whatsAppTemplate.create({
      data: {
        organizationId: ws.organizationId,
        companyId: ws.companyId,
        connectionId: connection.id,
        name: `retry_${randomUUID().slice(0, 8)}`,
        language: 'en_US',
        status: 'APPROVED',
        components: [{ type: 'BODY', text: 'Hello' }],
        lastSyncedAt: new Date(),
      },
    });
    const automationId = await activate(ws, linearGraph(sendTemplateNode('tpl', template.id)));
    await receiveInbound(ws, 'what is the price?');
    fakeMeta.failuresRemaining = 1;

    const run = await runOf(automationId);
    expect(await deliverNextStep(app, run.id, { ignoreDelay: true })).toBe('retrying');
    const step = await prisma().automationStepRun.findFirstOrThrow({ where: { automationRunId: run.id } });
    expect(step.errorCode).toBe('meta_unavailable');
    expect(await quotaUsed(ws)).toBe(0);
  });

  // --- 5: permanent stays permanent ---------------------------------------

  it.each([400, 403, 404])('keeps an ordinary Meta %i permanent', async (status) => {
    const { ws, run } = await seedAutomationRun(status, linearGraph(sendTextNode('reply', 'Permanent failure.')));

    expect(await deliverNextStep(app, run.id, { ignoreDelay: true })).toBe('failed');
    const failed = await prisma().automationRun.findUniqueOrThrow({ where: { id: run.id } });
    expect(failed.status).toBe('FAILED');
    expect(failed.errorCode).toBe('send_text_failed');
    // A rejected (attempted) send stays counted, exactly like a manual send.
    expect(await quotaUsed(ws)).toBe(1);
  });

  // --- 6-7: retry succeeds, once, for one quota unit -----------------------

  it('retries after a 429 and succeeds with one message and one quota unit', async () => {
    const { ws, run } = await seedAutomationRun(429, linearGraph(sendTextNode('reply', 'Eventually sent.')));

    expect(await deliverNextStep(app, run.id, { ignoreDelay: true })).toBe('retrying');
    await makeDue(run.id);
    // Meta accepts this time.
    expect(await deliverNextStep(app, run.id, { ignoreDelay: true })).toBe('completed');

    const messages = await outbound(ws);
    // One logical message: the failed attempt's row plus the delivered one
    // would be two, so the engine must leave exactly one SENT and no more
    // than one attempt row per attempt made.
    expect(messages.filter((message) => message.status === 'SENT')).toHaveLength(1);
    expect(messages.filter((message) => message.status === 'FAILED')).toHaveLength(1);
    // Two Meta calls were made (one refused, one accepted) but only one unit
    // is charged, because the refused attempt's reservation was released.
    expect(fakeMeta.textSendCalls).toBeGreaterThanOrEqual(2);
    expect(await quotaUsed(ws)).toBe(1);
    expect((await prisma().automationRun.findUniqueOrThrow({ where: { id: run.id } })).status).toBe('COMPLETED');
  });

  it('does not send twice when the same attempt is delivered twice', async () => {
    const { ws, run } = await seedAutomationRun(429, linearGraph(sendTextNode('reply', 'Once only.')), 0);
    // No failures configured: the first delivery sends and completes.
    expect(await deliverNextStep(app, run.id, { ignoreDelay: true })).toBe('completed');
    const before = (await outbound(ws)).length;
    const quotaBefore = await quotaUsed(ws);

    // A duplicate job for a finished run changes nothing.
    expect(['not-queued', 'skipped']).toContain(await deliverNextStep(app, run.id, { ignoreDelay: true }));
    expect(await outbound(ws)).toHaveLength(before);
    expect(await quotaUsed(ws)).toBe(quotaBefore);
  });

  // --- 8: bounded ----------------------------------------------------------

  it('gives up after the bounded number of attempts', async () => {
    const { ws, run } = await seedAutomationRun(429, linearGraph(sendTextNode('reply', 'Never accepted.')), 99);

    for (let attempt = 1; attempt < AUTOMATION_STEP_MAX_ATTEMPTS; attempt += 1) {
      expect(await deliverNextStep(app, run.id, { ignoreDelay: true })).toBe('retrying');
      await makeDue(run.id);
    }
    expect(await deliverNextStep(app, run.id, { ignoreDelay: true })).toBe('failed');

    const failed = await prisma().automationRun.findUniqueOrThrow({ where: { id: run.id } });
    expect(failed.status).toBe('FAILED');
    expect(failed.errorCode).toBe('meta_unavailable');
    const step = await prisma().automationStepRun.findFirstOrThrow({ where: { automationRunId: run.id } });
    expect(step.attempt).toBe(AUTOMATION_STEP_MAX_ATTEMPTS);
    expect(step.errorMessage).toContain(`Gave up after ${AUTOMATION_STEP_MAX_ATTEMPTS} attempts`);
    // Every attempt failed transiently — WhatsApp never accepted anything —
    // so each reservation was handed back and the run costs nothing. A
    // permanent Meta rejection still stays counted (see the 4xx cases above).
    expect(await quotaUsed(ws)).toBe(0);
    // Nothing is left queued after a permanent give-up.
    expect(await prisma().automationRun.count({ where: { id: run.id, status: 'WAITING' } })).toBe(0);
  });

  // --- 9-10: unchanged error contracts ------------------------------------

  it('keeps the Inbox 409 contract unchanged for a Meta failure', async () => {
    const ws = await connectedWorkspace();
    await receiveInbound(ws, 'open the window please');
    const conversation = await prisma().conversation.findFirstOrThrow({ where: { companyId: ws.companyId } });

    fakeMeta.failuresRemaining = 1;
    const res = await http()
      .post(`/inbox/conversations/${conversation.id}/reply`)
      .set('Cookie', ws.cookie)
      .send({ body: 'This one hits a 429.' });

    expect(res.status).toBe(409);
    expect(res.body).toEqual({
      statusCode: 409,
      message: 'Too many requests. Please retry later.',
      error: 'Conflict',
    });
    // The manual path keeps its existing rule: attempted means counted.
    expect(await quotaUsed(ws)).toBe(1);
  });

  it('keeps the public API send_failed contract unchanged for a Meta failure', async () => {
    const ws = await connectedWorkspace();
    await receiveInbound(ws, 'open the window please');
    const contact = await prisma().contact.findFirstOrThrow({ where: { companyId: ws.companyId } });
    const created = await http()
      .post('/api-keys')
      .set('Cookie', ws.cookie)
      .send({ name: 'Retry contract key', scopes: [...API_KEY_SCOPES] });
    expect(created.status).toBe(201);
    const key = created.body.key as string;

    fakeMeta.failuresRemaining = 1;
    const res = await http()
      .post('/v1/messages/text')
      .set('authorization', `Bearer ${key}`)
      .send({ to: contact.waId, text: 'This one hits a 429 too.' });

    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('send_failed');
    expect(res.body.error.message).toContain('Too many requests');
  });
});
