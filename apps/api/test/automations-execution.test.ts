import { createHmac, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { INestApplication } from '@nestjs/common';
import { AUTOMATION_MAX_STEPS_PER_RUN, type AutomationGraph } from '@cloudvision/shared';
import { createTestApp, getPrisma, grantPlan, loginAndGetCookie, seedOrgWithUser, selectWorkspace } from './helpers';
import { FakeMetaGraphClient } from './fake-meta-graph-client';
import { closeWebhookQueue, deliverQueuedJobForBody, webhookQueue } from './webhook-queue-harness';
import { WebhookReceiver } from './outbound-webhook-harness';
import {
  automationQueue,
  closeAutomationQueue,
  conditionNode,
  delayNode,
  deliverNextStep,
  drainRun,
  edge,
  linearGraph,
  queuedStepsFor,
  sendTemplateNode,
  sendTextNode,
  startAutomationWorker,
  triggerNode,
  webhookNode,
} from './automation-harness';

const META_APP_SECRET = 'test-meta-app-secret';
const ACCESS_TOKEN = `EAAG${'x'.repeat(40)}`;
const WAIT = { timeout: 15_000, interval: 50 };

/**
 * Automations: triggering from real inbound Meta webhooks, and executing the
 * resulting runs through the real BullMQ job contract.
 */
describe('Automations — execution', () => {
  let app: INestApplication;
  let fakeMeta: FakeMetaGraphClient;
  let receiver: WebhookReceiver;

  beforeAll(async () => {
    fakeMeta = new FakeMetaGraphClient();
    app = await createTestApp({ metaClient: fakeMeta });
    receiver = new WebhookReceiver();
    await receiver.start();
  });

  afterEach(async () => {
    await automationQueue().obliterate({ force: true });
  });

  afterAll(async () => {
    await automationQueue().obliterate({ force: true });
    await webhookQueue().obliterate({ force: true });
    await closeAutomationQueue();
    await closeWebhookQueue();
    await receiver.stop();
    await app.close();
  });

  const prisma = () => getPrisma(app);
  const http = () => request(app.getHttpServer());

  interface Workspace {
    userId: string;
    organizationId: string;
    companyId: string;
    cookie: string;
    phoneNumberId: string;
  }

  function signMeta(body: string): string {
    return `sha256=${createHmac('sha256', META_APP_SECRET).update(body).digest('hex')}`;
  }

  function newWaId(): string {
    return `1555${randomUUID().replace(/\D/g, '').padEnd(9, '7').slice(0, 9)}`;
  }

  function inboundBody(phoneNumberId: string, text: string, options: { waId?: string; messageId?: string } = {}): string {
    return JSON.stringify({
      object: 'whatsapp_business_account',
      entry: [
        {
          id: 'waba-automations',
          changes: [
            {
              field: 'messages',
              value: {
                messaging_product: 'whatsapp',
                metadata: { display_phone_number: '15550000000', phone_number_id: phoneNumberId },
                contacts: [{ profile: { name: 'Automation Tester' }, wa_id: options.waId ?? newWaId() }],
                messages: [
                  {
                    from: options.waId ?? newWaId(),
                    id: options.messageId ?? `wamid.${randomUUID()}`,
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

  async function connectedWorkspace(overrides: { automationLimit?: number; monthlyOutboundMessageLimit?: number } = {}): Promise<Workspace> {
    const member = await seedOrgWithUser(prisma(), 'COMPANY_ADMIN');
    await grantPlan(prisma(), member, { automationLimit: 5, ...overrides });
    const cookie = await loginAndGetCookie(app, member.email);
    await selectWorkspace(app, cookie, member.organizationId, member.companyId);
    const phoneNumberId = randomUUID().replace(/\D/g, '').padEnd(15, '8').slice(0, 15);
    const wabaId = `waba${phoneNumberId}`.slice(0, 15);
    fakeMeta.registerWaba(wabaId, [phoneNumberId]);
    const res = await http()
      .post('/whatsapp/connection/manual')
      .set('Cookie', cookie)
      .send({ phoneNumberId, wabaId, accessToken: ACCESS_TOKEN, webhookVerifyToken: 'a-verify-token-value' });
    if (res.status !== 200) throw new Error(`connect failed: ${res.status} ${JSON.stringify(res.body)}`);
    return { ...member, cookie, phoneNumberId };
  }

  /** Creates, publishes and activates an automation in one step. */
  async function activate(ws: Workspace, graph: AutomationGraph, name = `Auto ${randomUUID().slice(0, 6)}`): Promise<string> {
    const created = await http().post('/automations').set('Cookie', ws.cookie).send({ name, graph });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const id = created.body.automation.id as string;
    const activated = await http().post(`/automations/${id}/activate`).set('Cookie', ws.cookie).send();
    expect(activated.status, JSON.stringify(activated.body)).toBe(200);
    return id;
  }

  /** Posts a signed Meta webhook and runs its processing job, exactly as the worker would. */
  async function receiveInbound(ws: Workspace, text: string, options: { waId?: string; messageId?: string } = {}): Promise<void> {
    const body = inboundBody(ws.phoneNumberId, text, options);
    const res = await http()
      .post('/webhooks/meta/whatsapp')
      .set('content-type', 'application/json')
      .set('x-hub-signature-256', signMeta(body))
      .send(body);
    expect(res.status).toBe(200);
    await deliverQueuedJobForBody(app, body);
  }

  const runsOf = (automationId: string) =>
    prisma().automationRun.findMany({ where: { automationId }, orderBy: { startedAt: 'asc' } });

  const outboundMessages = (ws: Workspace) =>
    prisma().message.findMany({ where: { companyId: ws.companyId, direction: 'OUTBOUND' }, orderBy: { createdAt: 'asc' } });

  const quotaUsed = async (ws: Workspace): Promise<number> => {
    const period = await prisma().outboundMessageUsagePeriod.findFirst({ where: { companyId: ws.companyId } });
    return period?.reservedCount ?? 0;
  };

  // --- 13-18: triggering ---------------------------------------------------

  it('starts a run from an inbound message that matches, and none from one that does not', async () => {
    const ws = await connectedWorkspace();
    const automationId = await activate(ws, linearGraph(sendTextNode('reply', 'Our price list is attached.')));

    await receiveInbound(ws, 'what is the price?');
    expect(await runsOf(automationId)).toHaveLength(1);

    await receiveInbound(ws, 'hello there');
    expect(await runsOf(automationId)).toHaveLength(1);
  });

  it('matches equals and starts_with exactly', async () => {
    const ws = await connectedWorkspace();
    const equalsId = await activate(
      ws,
      linearGraph(sendTextNode('reply', 'exact'), { trigger: { operator: 'equals', value: 'price' } }),
    );
    const startsId = await activate(
      ws,
      linearGraph(sendTextNode('reply', 'prefix'), { trigger: { operator: 'starts_with', value: 'price' } }),
    );

    await receiveInbound(ws, 'price');
    expect(await runsOf(equalsId)).toHaveLength(1);
    expect(await runsOf(startsId)).toHaveLength(1);

    // "price list" starts with "price" but does not equal it.
    await receiveInbound(ws, 'price list please');
    expect(await runsOf(equalsId)).toHaveLength(1);
    expect(await runsOf(startsId)).toHaveLength(2);
  });

  it('does not start a second run when Meta redelivers the same message', async () => {
    const ws = await connectedWorkspace();
    const automationId = await activate(ws, linearGraph(sendTextNode('reply', 'once only')));
    const messageId = `wamid.${randomUUID()}`;
    const waId = newWaId();

    await receiveInbound(ws, 'price please', { messageId, waId });
    await receiveInbound(ws, 'price please', { messageId, waId });

    expect(await runsOf(automationId)).toHaveLength(1);
    expect(await prisma().message.count({ where: { companyId: ws.companyId, metaMessageId: messageId } })).toBe(1);
  });

  it('never retriggers from an automation’s own outbound message', async () => {
    const ws = await connectedWorkspace();
    // A trigger that would match the automation's own reply text if outbound
    // messages could ever trigger.
    const automationId = await activate(
      ws,
      linearGraph(sendTextNode('reply', 'price update sent'), { trigger: { operator: 'contains', value: 'price' } }),
    );

    await receiveInbound(ws, 'price?');
    const runs = await runsOf(automationId);
    expect(runs).toHaveLength(1);
    await drainRun(app, runs[0]!.id);

    const outbound = await outboundMessages(ws);
    expect(outbound).toHaveLength(1);
    expect(outbound[0]!.body).toBe('price update sent');
    // Still exactly one run: the outbound send produced no new trigger.
    expect(await runsOf(automationId)).toHaveLength(1);
  });

  it('does not trigger for a PAUSED or ARCHIVED automation, but in-flight runs continue', async () => {
    const ws = await connectedWorkspace();
    // A delay followed by a step: a trailing delay would be a no-op, so the
    // engine completes those immediately rather than parking them.
    const automationId = await activate(ws, {
      version: 1,
      nodes: [triggerNode(), delayNode('wait', 5), sendTextNode('after', 'Still running.')],
      edges: [edge('trigger', 'wait'), edge('wait', 'after')],
    });

    await receiveInbound(ws, 'price');
    const [run] = await runsOf(automationId);
    expect(run).toBeDefined();
    // Start the delay, leaving the run WAITING.
    await deliverNextStep(app, run!.id, { ignoreDelay: true });
    expect((await prisma().automationRun.findUnique({ where: { id: run!.id } }))!.status).toBe('WAITING');

    await http().post(`/automations/${automationId}/pause`).set('Cookie', ws.cookie).send();
    await receiveInbound(ws, 'price again');
    expect(await runsOf(automationId)).toHaveLength(1);

    // The paused automation's existing run still finishes.
    await prisma().automationRun.update({ where: { id: run!.id }, data: { resumeAt: new Date(Date.now() - 1000) } });
    await drainRun(app, run!.id);
    expect((await prisma().automationRun.findUnique({ where: { id: run!.id } }))!.status).toBe('COMPLETED');
  });

  // --- 19-27: node execution ----------------------------------------------

  it('sends one text message and completes the run', async () => {
    const ws = await connectedWorkspace();
    const automationId = await activate(ws, linearGraph(sendTextNode('reply', 'Thanks — here is our price list.')));
    await receiveInbound(ws, 'price');
    const [run] = await runsOf(automationId);

    const outcomes = await drainRun(app, run!.id);
    expect(outcomes).toContain('completed');

    const outbound = await outboundMessages(ws);
    expect(outbound).toHaveLength(1);
    expect(outbound[0]!.body).toBe('Thanks — here is our price list.');
    expect(outbound[0]!.status).toBe('SENT');
    // An automation send has no acting user, like a public API send.
    expect(outbound[0]!.createdByUserId).toBeNull();
    expect(outbound[0]!.source).toBe('AUTOMATION');

    const steps = await prisma().automationStepRun.findMany({ where: { automationRunId: run!.id } });
    expect(steps).toHaveLength(1);
    expect(steps[0]!.status).toBe('COMPLETED');
    expect((await prisma().automationRun.findUnique({ where: { id: run!.id } }))!.status).toBe('COMPLETED');
  });

  it('sends one approved template and completes the run', async () => {
    const ws = await connectedWorkspace();
    const connection = await prisma().whatsAppConnection.findFirstOrThrow({ where: { companyId: ws.companyId } });
    const template = await prisma().whatsAppTemplate.create({
      data: {
        organizationId: ws.organizationId,
        companyId: ws.companyId,
        connectionId: connection.id,
        name: `welcome_${randomUUID().slice(0, 8)}`,
        language: 'en_US',
        status: 'APPROVED',
        components: [{ type: 'BODY', text: 'Thanks for your order.' }],
        lastSyncedAt: new Date(),
      },
    });
    const automationId = await activate(ws, linearGraph(sendTemplateNode('tpl', template.id)));

    await receiveInbound(ws, 'price');
    const [run] = await runsOf(automationId);
    expect(await drainRun(app, run!.id)).toContain('completed');

    const outbound = await outboundMessages(ws);
    expect(outbound).toHaveLength(1);
    expect(outbound[0]!.type).toBe('TEMPLATE');
    expect(outbound[0]!.source).toBe('AUTOMATION');
    expect(outbound[0]!.templateId).toBe(template.id);
  });

  it('takes the YES branch when the condition matches and the NO branch when it does not', async () => {
    const ws = await connectedWorkspace();
    const graph: AutomationGraph = {
      version: 1,
      nodes: [
        triggerNode({ trigger: { operator: 'any' } }),
        conditionNode('cond', 'contains', 'urgent'),
        sendTextNode('yes', 'We will prioritise this.'),
        sendTextNode('no', 'Thanks for getting in touch.'),
      ],
      edges: [edge('trigger', 'cond'), edge('cond', 'yes', 'YES'), edge('cond', 'no', 'NO')],
    };
    const automationId = await activate(ws, graph);

    await receiveInbound(ws, 'this is urgent please help');
    await receiveInbound(ws, 'just browsing');
    const runs = await runsOf(automationId);
    expect(runs).toHaveLength(2);
    for (const run of runs) await drainRun(app, run.id);

    const bodies = (await outboundMessages(ws)).map((message) => message.body);
    expect(bodies).toContain('We will prioritise this.');
    expect(bodies).toContain('Thanks for getting in touch.');

    // Scoped to this run set: the test database is shared across the suite.
    const branches = await prisma().automationStepRun.findMany({
      where: { nodeId: 'cond', automationRunId: { in: runs.map((run) => run.id) } },
      select: { branch: true },
    });
    expect(branches.map((step) => step.branch).sort()).toEqual(['NO', 'YES']);
  });

  it('parks a run on a delay and resumes it into the next step', async () => {
    const ws = await connectedWorkspace();
    const graph: AutomationGraph = {
      version: 1,
      nodes: [triggerNode(), delayNode('wait', 10), sendTextNode('after', 'Following up as promised.')],
      edges: [edge('trigger', 'wait'), edge('wait', 'after')],
    };
    const automationId = await activate(ws, graph);
    await receiveInbound(ws, 'price');
    const [run] = await runsOf(automationId);

    expect(await deliverNextStep(app, run!.id, { ignoreDelay: true })).toBe('waiting');
    const waiting = await prisma().automationRun.findUniqueOrThrow({ where: { id: run!.id } });
    expect(waiting.status).toBe('WAITING');
    expect(waiting.currentNodeId).toBe('after');
    expect(waiting.resumeAt!.getTime()).toBeGreaterThan(Date.now());
    // Nothing was sent while waiting.
    expect(await outboundMessages(ws)).toHaveLength(0);

    // A delayed job exists in Redis — but the durable record is resumeAt, so
    // the run resumes from the database alone once it is due.
    const delayed = await queuedStepsFor(run!.id);
    expect(delayed.some((job) => (job.opts.delay ?? 0) > 0)).toBe(true);

    await prisma().automationRun.update({ where: { id: run!.id }, data: { resumeAt: new Date(Date.now() - 1000) } });
    await drainRun(app, run!.id);
    expect((await outboundMessages(ws)).map((m) => m.body)).toEqual(['Following up as promised.']);
    expect((await prisma().automationRun.findUniqueOrThrow({ where: { id: run!.id } })).status).toBe('COMPLETED');
  });

  it('calls a webhook node and records a safe response preview', async () => {
    const ws = await connectedWorkspace();
    const path = `/automation-${randomUUID().slice(0, 8)}`;
    receiver.script(path, { status: 200, body: '{"ok":true}' });
    const automationId = await activate(ws, linearGraph(webhookNode('hook', receiver.url(path), { source: 'qa' })));

    await receiveInbound(ws, 'price');
    const [run] = await runsOf(automationId);
    expect(await drainRun(app, run!.id)).toContain('completed');

    expect(receiver.at(path)).toHaveLength(1);
    const body = JSON.parse(receiver.at(path)[0]!.rawBody) as Record<string, unknown>;
    expect(body.source).toBe('qa');
    expect((body.automation as { runId: string }).runId).toBe(run!.id);

    const step = await prisma().automationStepRun.findFirstOrThrow({ where: { automationRunId: run!.id, nodeId: 'hook' } });
    expect(step.status).toBe('COMPLETED');
    expect((step.output as { status: number }).status).toBe(200);
  });

  it('retries a webhook 500 with backoff, then fails the run cleanly', async () => {
    const ws = await connectedWorkspace();
    const path = `/failing-${randomUUID().slice(0, 8)}`;
    receiver.script(path, { status: 500, body: 'nope' });
    const automationId = await activate(ws, linearGraph(webhookNode('hook', receiver.url(path))));

    await receiveInbound(ws, 'price');
    const [run] = await runsOf(automationId);

    // Attempt 1 and 2 schedule a retry; the third exhausts the budget.
    expect(await deliverNextStep(app, run!.id, { ignoreDelay: true })).toBe('retrying');
    await prisma().automationRun.update({ where: { id: run!.id }, data: { resumeAt: new Date(Date.now() - 1000) } });
    expect(await deliverNextStep(app, run!.id, { ignoreDelay: true })).toBe('retrying');
    await prisma().automationRun.update({ where: { id: run!.id }, data: { resumeAt: new Date(Date.now() - 1000) } });
    expect(await deliverNextStep(app, run!.id, { ignoreDelay: true })).toBe('failed');

    const failed = await prisma().automationRun.findUniqueOrThrow({ where: { id: run!.id } });
    expect(failed.status).toBe('FAILED');
    expect(failed.errorCode).toBe('webhook_http_error');
    expect(receiver.at(path)).toHaveLength(3);
  });

  it('fails a run cleanly when its template is no longer approved (no infinite retry)', async () => {
    const ws = await connectedWorkspace();
    const connection = await prisma().whatsAppConnection.findFirstOrThrow({ where: { companyId: ws.companyId } });
    const template = await prisma().whatsAppTemplate.create({
      data: {
        organizationId: ws.organizationId,
        companyId: ws.companyId,
        connectionId: connection.id,
        name: `later_rejected_${randomUUID().slice(0, 8)}`,
        language: 'en_US',
        status: 'APPROVED',
        components: [{ type: 'BODY', text: 'Hello' }],
        lastSyncedAt: new Date(),
      },
    });
    const automationId = await activate(ws, linearGraph(sendTemplateNode('tpl', template.id)));
    // Meta rejects it after the automation was published.
    await prisma().whatsAppTemplate.update({ where: { id: template.id }, data: { status: 'REJECTED' } });

    await receiveInbound(ws, 'price');
    const [run] = await runsOf(automationId);
    expect(await deliverNextStep(app, run!.id, { ignoreDelay: true })).toBe('failed');

    const failed = await prisma().automationRun.findUniqueOrThrow({ where: { id: run!.id } });
    expect(failed.errorCode).toBe('template_not_approved');
    expect(await outboundMessages(ws)).toHaveLength(0);
    // Nothing is left queued: a permanent failure does not retry.
    expect(await queuedStepsFor(run!.id)).toHaveLength(0);
  });

  // --- 28-31: quota --------------------------------------------------------

  it('consumes exactly one outbound quota unit per text and per template, and never twice on a retry', async () => {
    const ws = await connectedWorkspace();
    const automationId = await activate(ws, linearGraph(sendTextNode('reply', 'One unit only.')));
    await receiveInbound(ws, 'price');
    const [run] = await runsOf(automationId);

    expect(await quotaUsed(ws)).toBe(0);
    await deliverNextStep(app, run!.id, { ignoreDelay: true });
    expect(await quotaUsed(ws)).toBe(1);

    // Replay the very same step: the step row is COMPLETED, so the engine
    // advances instead of sending again.
    const outcome = await deliverNextStep(app, run!.id, { ignoreDelay: true });
    expect(['not-queued', 'skipped', 'completed']).toContain(outcome);
    expect(await quotaUsed(ws)).toBe(1);
    expect(await outboundMessages(ws)).toHaveLength(1);
  });

  it('fails the step cleanly when the monthly outbound allowance is exhausted', async () => {
    const ws = await connectedWorkspace({ monthlyOutboundMessageLimit: 0 });
    const automationId = await activate(ws, linearGraph(sendTextNode('reply', 'Never sent.')));
    await receiveInbound(ws, 'price');
    const [run] = await runsOf(automationId);

    expect(await deliverNextStep(app, run!.id, { ignoreDelay: true })).toBe('failed');
    const failed = await prisma().automationRun.findUniqueOrThrow({ where: { id: run!.id } });
    expect(failed.errorCode).toBe('outbound_quota_exhausted');
    expect(await outboundMessages(ws)).toHaveLength(0);
  });

  // --- 32-34: durability ---------------------------------------------------

  it('does not duplicate an action when the same step job is delivered twice', async () => {
    const ws = await connectedWorkspace();
    const automationId = await activate(ws, linearGraph(sendTextNode('reply', 'Exactly once.')));
    await receiveInbound(ws, 'price');
    const [run] = await runsOf(automationId);

    // Two concurrent deliveries of the same run — only one claim wins.
    const [first, second] = await Promise.all([
      deliverNextStep(app, run!.id, { ignoreDelay: true }),
      deliverNextStep(app, run!.id, { ignoreDelay: true }),
    ]);
    expect([first, second].filter((outcome) => outcome === 'not-queued' || outcome === 'skipped').length).toBeGreaterThan(0);
    expect(await outboundMessages(ws)).toHaveLength(1);
    expect(await quotaUsed(ws)).toBe(1);
  });

  it('recovers a run whose job was lost, through the sweep endpoint', async () => {
    const ws = await connectedWorkspace();
    const automationId = await activate(ws, linearGraph(sendTextNode('reply', 'Recovered.')));
    await receiveInbound(ws, 'price');
    const [run] = await runsOf(automationId);

    // Simulate Redis losing every job (a flush, or an enqueue that failed).
    await automationQueue().obliterate({ force: true });
    expect(await queuedStepsFor(run!.id)).toHaveLength(0);

    const sweep = await http()
      .post('/internal/automations/sweep')
      .set('authorization', `Bearer ${process.env.INTERNAL_WORKER_SECRET}`);
    expect(sweep.status).toBe(200);
    expect(sweep.body.enqueued).toBeGreaterThanOrEqual(1);
    expect(await queuedStepsFor(run!.id)).toHaveLength(1);

    await drainRun(app, run!.id);
    expect(await outboundMessages(ws)).toHaveLength(1);
  });

  it('stops a run that exceeds the maximum number of steps', async () => {
    const ws = await connectedWorkspace();
    const automationId = await activate(ws, linearGraph(sendTextNode('reply', 'capped')));
    await receiveInbound(ws, 'price');
    const [run] = await runsOf(automationId);

    // Pretend this run has already executed its whole budget.
    await prisma().automationRun.update({
      where: { id: run!.id },
      data: { stepsExecuted: AUTOMATION_MAX_STEPS_PER_RUN },
    });
    expect(await deliverNextStep(app, run!.id, { ignoreDelay: true })).toBe('failed');
    const failed = await prisma().automationRun.findUniqueOrThrow({ where: { id: run!.id } });
    expect(failed.errorCode).toBe('max_steps_exceeded');
    expect(await outboundMessages(ws)).toHaveLength(0);
  });

  it('runs end to end through a real BullMQ worker', async () => {
    const ws = await connectedWorkspace();
    const path = `/e2e-${randomUUID().slice(0, 8)}`;
    receiver.script(path, { status: 200, body: 'ok' });
    const graph: AutomationGraph = {
      version: 1,
      nodes: [triggerNode(), sendTextNode('reply', 'On it.'), webhookNode('hook', receiver.url(path))],
      edges: [edge('trigger', 'reply'), edge('reply', 'hook')],
    };
    const automationId = await activate(ws, graph);
    const worker = await startAutomationWorker(app);
    try {
      await receiveInbound(ws, 'price');
      await expect
        .poll(async () => (await runsOf(automationId))[0]?.status, WAIT)
        .toBe('COMPLETED');
    } finally {
      await worker.close();
    }
    expect(await outboundMessages(ws)).toHaveLength(1);
    expect(receiver.at(path)).toHaveLength(1);
    expect(await quotaUsed(ws)).toBe(1);
  });

  // --- run history ---------------------------------------------------------

  it('exposes run history with per-step detail and no credentials', async () => {
    const ws = await connectedWorkspace();
    const automationId = await activate(ws, linearGraph(sendTextNode('reply', 'History please.')));
    await receiveInbound(ws, 'price');
    const [run] = await runsOf(automationId);
    await drainRun(app, run!.id);

    const list = await http().get(`/automations/${automationId}/runs`).set('Cookie', ws.cookie);
    expect(list.status).toBe(200);
    expect(list.body.runs).toHaveLength(1);
    expect(list.body.runs[0].status).toBe('COMPLETED');
    expect(list.body.runs[0].contact.waId).toBeTruthy();
    expect(list.body.runs[0].durationMs).toBeGreaterThanOrEqual(0);

    const detail = await http().get(`/automations/${automationId}/runs/${run!.id}`).set('Cookie', ws.cookie);
    expect(detail.status).toBe(200);
    expect(detail.body.run.steps).toHaveLength(1);
    expect(detail.body.run.steps[0].nodeType).toBe('ACTION_SEND_TEXT');
    expect(detail.body.run.graph.nodes.length).toBeGreaterThan(0);
    const serialized = JSON.stringify(detail.body);
    expect(serialized).not.toContain(ACCESS_TOKEN);
    expect(serialized.toLowerCase()).not.toContain('authorization');
  });

  it('cancels active runs on request without deleting history', async () => {
    const ws = await connectedWorkspace();
    const automationId = await activate(ws, {
      version: 1,
      nodes: [triggerNode(), delayNode('wait', 30), sendTextNode('after', 'Never sent — cancelled first.')],
      edges: [edge('trigger', 'wait'), edge('wait', 'after')],
    });
    await receiveInbound(ws, 'price');
    const [run] = await runsOf(automationId);
    await deliverNextStep(app, run!.id, { ignoreDelay: true });

    const cancelled = await http().post(`/automations/${automationId}/cancel-runs`).set('Cookie', ws.cookie).send();
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.cancelled).toBe(1);

    const after = await prisma().automationRun.findUniqueOrThrow({ where: { id: run!.id } });
    expect(after.status).toBe('CANCELLED');
    expect(await prisma().automationRun.count({ where: { automationId } })).toBe(1);
  });
});
