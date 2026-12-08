import { createHmac, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import type { INestApplication } from '@nestjs/common';
import { digestWebhookPayload } from '@cloudvision/shared';
import {
  WebhooksService,
  WEBHOOK_MAX_ATTEMPTS,
  WEBHOOK_PROCESSING_LEASE_MS,
  WEBHOOK_RECEIVED_STALE_MS,
} from '../src/webhooks/webhooks.service';
import {
  WebhookQueueService,
  WEBHOOK_PROCESSING_JOB as API_JOB_NAME,
  WEBHOOK_PROCESSING_QUEUE_NAME as API_QUEUE_NAME,
} from '../src/webhooks/webhook-queue.service';
import {
  WEBHOOK_PROCESSING_JOB as WORKER_JOB_NAME,
  WEBHOOK_PROCESSING_QUEUE_NAME as WORKER_QUEUE_NAME,
} from '../../worker/src/webhook-queue';
import { OpsService } from '../src/admin/ops.service';
import { createTestApp, getPrisma, loginAndGetCookie, seedOrgWithUser, selectWorkspace } from './helpers';
import { FakeMetaGraphClient } from './fake-meta-graph-client';
import {
  addUndedupedJob,
  closeWebhookQueue,
  getQueuedJob,
  startWebhookWorker,
  webhookQueue,
  type RunningWebhookWorker,
} from './webhook-queue-harness';

const APP_SECRET = 'test-meta-app-secret';
/** Nothing listens here: a real, unreachable Redis for outage tests. */
const UNREACHABLE_REDIS_URL = 'redis://127.0.0.1:6399';
const WAIT = { timeout: 15_000, interval: 50 };

function sign(body: string): string {
  return `sha256=${createHmac('sha256', APP_SECRET).update(body).digest('hex')}`;
}

function inboundBody(phoneNumberId: string, text: string): string {
  const waId = `1555${randomUUID().replace(/\D/g, '').padEnd(9, '1').slice(0, 9)}`;
  return JSON.stringify({
    object: 'whatsapp_business_account',
    entry: [
      {
        id: 'waba-1',
        changes: [
          {
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              metadata: { display_phone_number: '15550000000', phone_number_id: phoneNumberId },
              contacts: [{ profile: { name: 'Async Tester' }, wa_id: waId }],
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

type ProcessEvent = (eventId: string, payload: unknown, metaPhoneNumberId: string | null) => Promise<void>;

/**
 * Step 2: Meta webhook business logic runs asynchronously, off the HTTP
 * request, through BullMQ.
 *
 *   Meta → POST (verify, store/dedupe, enqueue id) → 200
 *   meta-webhook-processing job → worker → internal endpoint → DB claim →
 *   process stored payload → PROCESSED / FAILED / ABANDONED
 *
 * Everything here is real: PostgreSQL, Redis, the BullMQ queue, BullMQ
 * Worker consumers running apps/worker's own processor code, and HTTP
 * callbacks into the listening test app. Waiting is always on an observable
 * condition (vi.waitFor polling a row or a job), never a fixed sleep.
 */
describe('Webhook asynchronous processing via BullMQ (Step 2)', () => {
  let app: INestApplication;
  let fakeMeta: FakeMetaGraphClient;
  let service: WebhooksService;
  const workers: RunningWebhookWorker[] = [];

  beforeAll(async () => {
    fakeMeta = new FakeMetaGraphClient();
    app = await createTestApp({ metaClient: fakeMeta });
    service = app.get(WebhooksService);
    // Start from an empty queue so no job left by another run is consumed here.
    await webhookQueue().obliterate({ force: true });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    while (workers.length > 0) await workers.pop()!.close();
  });

  afterAll(async () => {
    await webhookQueue().obliterate({ force: true });
    await closeWebhookQueue();
    await app.close();
  });

  async function worker(options: { concurrency?: number } = {}) {
    const running = await startWebhookWorker(app, options);
    workers.push(running);
    return running;
  }

  function postRaw(target: INestApplication, body: string, signature = sign(body)) {
    return request(target.getHttpServer())
      .post('/webhooks/meta/whatsapp')
      .set('content-type', 'application/json')
      .set('x-hub-signature-256', signature)
      .send(body);
  }

  async function connectedWorkspace() {
    const prisma = getPrisma(app);
    const member = await seedOrgWithUser(prisma, 'COMPANY_ADMIN');
    const cookie = await loginAndGetCookie(app, member.email);
    await selectWorkspace(app, cookie, member.organizationId, member.companyId);
    const phoneNumberId = randomUUID().replace(/\D/g, '').padEnd(15, '6').slice(0, 15);
    const wabaId = `waba${phoneNumberId}`.slice(0, 15);
    fakeMeta.registerWaba(wabaId, [phoneNumberId]);
    const res = await request(app.getHttpServer())
      .post('/whatsapp/connection/manual')
      .set('Cookie', cookie)
      .send({ phoneNumberId, wabaId, accessToken: 'EAAG' + 'x'.repeat(40), webhookVerifyToken: 'a-verify-token-value' });
    if (res.status !== 200) throw new Error(`connect failed: ${res.status} ${JSON.stringify(res.body)}`);
    return { ...member, phoneNumberId };
  }

  function eventByBody(body: string) {
    return getPrisma(app).metaWebhookEvent.findUniqueOrThrow({ where: { eventDigest: digestWebhookPayload(body) } });
  }

  function insertStoredEvent(body: string, phoneNumberId: string, data: Record<string, unknown> = {}) {
    return getPrisma(app).metaWebhookEvent.create({
      data: { eventDigest: digestWebhookPayload(body), metaPhoneNumberId: phoneNumberId, payload: JSON.parse(body), ...data },
    });
  }

  function spyProcessEvent() {
    return vi.spyOn(service as unknown as { processEvent: ProcessEvent }, 'processEvent');
  }

  function callsFor(spy: { mock: { calls: unknown[][] } }, eventId: string): number {
    return spy.mock.calls.filter((call) => call[0] === eventId).length;
  }

  function outcomesFor(running: RunningWebhookWorker[], eventId: string): string[] {
    return running
      .flatMap((w) => w.completed)
      .filter((entry) => entry.webhookEventId === eventId)
      .map((entry) => entry.outcome ?? 'null')
      .sort();
  }

  async function jobsForEvent(eventId: string) {
    const jobs = await webhookQueue().getJobs(['waiting', 'active', 'delayed', 'prioritized']);
    return jobs.filter((job) => job?.data?.webhookEventId === eventId);
  }

  function messageCount(organizationId: string) {
    return getPrisma(app).message.count({ where: { organizationId } });
  }

  /** Slows real processing so concurrent claimants genuinely overlap. */
  function slowProcessEvent(delayMs: number) {
    const internals = service as unknown as { processEvent: ProcessEvent };
    const real = internals.processEvent.bind(service);
    return vi.spyOn(internals, 'processEvent').mockImplementation(async (...args) => {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      return real(...args);
    });
  }

  it('shares its queue contract with apps/worker exactly', () => {
    expect(API_QUEUE_NAME).toBe('meta-webhook-processing');
    expect(WORKER_QUEUE_NAME).toBe(API_QUEUE_NAME);
    expect(WORKER_JOB_NAME).toBe(API_JOB_NAME);
  });

  // ------------------------------------------------------------------ 1
  it('1. a valid webhook is stored, queued, acknowledged before processing, and processed by the worker', async () => {
    const workspace = await connectedWorkspace();
    const body = inboundBody(workspace.phoneNumberId, 'Hello async');

    // Processing cannot complete until the test releases it.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const internals = service as unknown as { processEvent: ProcessEvent };
    const real = internals.processEvent.bind(service);
    const spy = vi.spyOn(internals, 'processEvent').mockImplementation(async (...args) => {
      await gate;
      return real(...args);
    });
    const running = await worker();

    const res = await postRaw(app, body);
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('accepted');

    // The request returned while processing was still impossible to finish.
    const atAck = await eventByBody(body);
    expect(['RECEIVED', 'PROCESSING']).toContain(atAck.status);
    expect(await messageCount(workspace.organizationId)).toBe(0);

    release();
    await vi.waitFor(async () => expect((await eventByBody(body)).status).toBe('PROCESSED'), WAIT);
    await vi.waitFor(() => expect(outcomesFor([running], atAck.id)).toEqual(['processed']), WAIT);

    const event = await eventByBody(body);
    expect(event.attemptCount).toBe(1);
    expect(event.claimToken).toBeNull();
    expect(callsFor(spy, event.id)).toBe(1);
    expect(await messageCount(workspace.organizationId)).toBe(1);
  });

  // ------------------------------------------------------------------ 2
  it('2. the HTTP path structurally cannot process: with no consumer running the request still completes, and nothing is processed', async () => {
    const workspace = await connectedWorkspace();
    const body = inboundBody(workspace.phoneNumberId, 'No consumer yet');
    const spy = spyProcessEvent().mockRejectedValue(new Error('processEvent must never run in the request path'));

    const res = await postRaw(app, body);
    expect(res.status).toBe(200);

    const stored = await eventByBody(body);
    expect(stored.status).toBe('RECEIVED');
    expect(stored.attemptCount).toBe(0);
    expect(spy).not.toHaveBeenCalled();

    // Durably queued, carrying only the event id.
    const job = await getQueuedJob(stored.id);
    expect(job).toBeTruthy();
    expect(await job!.getState()).toBe('waiting');
    expect(job!.data).toEqual({ webhookEventId: stored.id });

    vi.restoreAllMocks();
    await worker();
    await vi.waitFor(async () => expect((await eventByBody(body)).status).toBe('PROCESSED'), WAIT);
    expect(await messageCount(workspace.organizationId)).toBe(1);
  });

  // ------------------------------------------------------------------ 3
  it('3. a PROCESSED duplicate returns success without enqueueing or processing again', async () => {
    const workspace = await connectedWorkspace();
    const body = inboundBody(workspace.phoneNumberId, 'Processed once');
    const spy = spyProcessEvent();
    await worker();

    expect((await postRaw(app, body)).body.status).toBe('accepted');
    await vi.waitFor(async () => expect((await eventByBody(body)).status).toBe('PROCESSED'), WAIT);
    const { id } = await eventByBody(body);

    const enqueueSpy = vi.spyOn(app.get(WebhookQueueService), 'enqueue');
    const duplicate = await postRaw(app, body);
    expect(duplicate.status).toBe(200);
    expect(duplicate.body.status).toBe('duplicate');
    expect(enqueueSpy).not.toHaveBeenCalled();
    expect(await jobsForEvent(id)).toHaveLength(0);

    expect(callsFor(spy, id)).toBe(1);
    expect((await eventByBody(body)).attemptCount).toBe(1);
    expect(await messageCount(workspace.organizationId)).toBe(1);
  });

  // ------------------------------------------------------------------ 4
  it('4. a duplicate delivery while still RECEIVED collapses into one job and one domain effect', async () => {
    const workspace = await connectedWorkspace();
    const body = inboundBody(workspace.phoneNumberId, 'Delivered twice');
    const spy = spyProcessEvent();

    expect((await postRaw(app, body)).body.status).toBe('accepted');
    expect((await postRaw(app, body)).body.status).toBe('duplicate');
    const { id, status } = await eventByBody(body);
    expect(status).toBe('RECEIVED');
    expect(await jobsForEvent(id)).toHaveLength(1);

    const running = await worker();
    await vi.waitFor(async () => expect((await eventByBody(body)).status).toBe('PROCESSED'), WAIT);
    await vi.waitFor(() => expect(outcomesFor([running], id)).toEqual(['processed']), WAIT);
    expect(callsFor(spy, id)).toBe(1);
    expect(await messageCount(workspace.organizationId)).toBe(1);
  });

  // ---------------------------------------------------------------- 5 + 6
  it('5/6. Redis unavailable after the durable insert: the webhook is acknowledged and kept; once Redis is back the sweep queues it and it is processed', async () => {
    const workspace = await connectedWorkspace();
    const body = inboundBody(workspace.phoneNumberId, 'Survives a Redis outage');
    // Same database, but this API instance's queue producer points at a
    // Redis that does not exist.
    const redisDownApp = await createTestApp({ metaClient: fakeMeta, webhookQueueRedisUrl: UNREACHABLE_REDIS_URL });
    try {
      const spy = spyProcessEvent();
      const downService = redisDownApp.get(WebhooksService);
      const downSpy = vi.spyOn(downService as unknown as { processEvent: ProcessEvent }, 'processEvent');

      const res = await postRaw(redisDownApp, body);
      // 200: the durable row is ours, and the sweep owns getting it queued.
      expect(res.status).toBe(200);
      expect(res.body.status).toBe('accepted');

      const stored = await eventByBody(body);
      expect(stored.status).toBe('RECEIVED');
      // Enqueue failure consumed no processing attempt.
      expect(stored.attemptCount).toBe(0);
      expect(await jobsForEvent(stored.id)).toHaveLength(0);
      expect(callsFor(spy, stored.id) + callsFor(downSpy, stored.id)).toBe(0);

      // A sweep while Redis is still down reports the failure and marks nothing.
      await getPrisma(app).metaWebhookEvent.update({
        where: { id: stored.id },
        data: { receivedAt: new Date(Date.now() - WEBHOOK_RECEIVED_STALE_MS - 1_000) },
      });
      const downSweep = await downService.enqueueRecoverableEvents();
      expect(downSweep.enqueueFailed).toBe(true);
      expect(downSweep.enqueued).toBe(0);
      const afterDownSweep = await eventByBody(body);
      expect(afterDownSweep.status).toBe('RECEIVED');
      expect(afterDownSweep.attemptCount).toBe(0);

      // Redis "restored" (an API instance whose Redis works): the sweep
      // queues the stranded event and the worker processes it.
      const sweep = await service.enqueueRecoverableEvents();
      expect(sweep.enqueueFailed).toBe(false);
      expect(sweep.stranded).toBeGreaterThanOrEqual(1);
      expect(await jobsForEvent(stored.id)).toHaveLength(1);

      await worker();
      await vi.waitFor(async () => expect((await eventByBody(body)).status).toBe('PROCESSED'), WAIT);
      expect((await eventByBody(body)).attemptCount).toBe(1);
      expect(callsFor(spy, stored.id)).toBe(1);
      expect(await messageCount(workspace.organizationId)).toBe(1);
    } finally {
      await redisDownApp.close();
    }
  });

  // ------------------------------------------------------------------ 7
  it('7. duplicate BullMQ jobs for one event (bypassing job-id dedupe): only one claim succeeds, business processing runs once', async () => {
    const workspace = await connectedWorkspace();
    const body = inboundBody(workspace.phoneNumberId, 'Three jobs, one effect');
    const stored = await insertStoredEvent(body, workspace.phoneNumberId);
    for (const suffix of ['a', 'b', 'c']) await addUndedupedJob(stored.id, `dup-${stored.id}-${suffix}`);
    const spy = slowProcessEvent(300);

    const running = await worker({ concurrency: 5 });
    await vi.waitFor(() => expect(outcomesFor([running], stored.id)).toHaveLength(3), WAIT);

    expect(outcomesFor([running], stored.id)).toEqual(['processed', 'skipped', 'skipped']);
    expect(callsFor(spy, stored.id)).toBe(1);
    const event = await eventByBody(body);
    expect(event.status).toBe('PROCESSED');
    expect(event.attemptCount).toBe(1);
    expect(await messageCount(workspace.organizationId)).toBe(1);
  });

  // ------------------------------------------------------------------ 8
  it('8. two worker consumers racing for the same event: one processing execution', async () => {
    const workspace = await connectedWorkspace();
    const body = inboundBody(workspace.phoneNumberId, 'Two consumers');
    const stored = await insertStoredEvent(body, workspace.phoneNumberId);
    const spy = slowProcessEvent(500);

    // Both consumers are up and idle before either job exists.
    const consumerA = await worker({ concurrency: 1 });
    const consumerB = await worker({ concurrency: 1 });
    await addUndedupedJob(stored.id, `race-${stored.id}-a`);
    await addUndedupedJob(stored.id, `race-${stored.id}-b`);

    await vi.waitFor(() => expect(outcomesFor([consumerA, consumerB], stored.id)).toHaveLength(2), WAIT);
    expect(outcomesFor([consumerA, consumerB], stored.id)).toEqual(['processed', 'skipped']);
    // Each consumer really handled one of them concurrently.
    expect(consumerA.completed.filter((c) => c.webhookEventId === stored.id)).toHaveLength(1);
    expect(consumerB.completed.filter((c) => c.webhookEventId === stored.id)).toHaveLength(1);
    expect(callsFor(spy, stored.id)).toBe(1);
    expect((await eventByBody(body)).attemptCount).toBe(1);
    expect(await messageCount(workspace.organizationId)).toBe(1);
  });

  // ------------------------------------------------------------------ 9
  it('9a. the worker dying mid-job does not abandon processing already claimed by the API', async () => {
    const workspace = await connectedWorkspace();
    const body = inboundBody(workspace.phoneNumberId, 'Worker killed mid-job');
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const internals = service as unknown as { processEvent: ProcessEvent };
    const real = internals.processEvent.bind(service);
    vi.spyOn(internals, 'processEvent').mockImplementation(async (...args) => {
      await gate;
      return real(...args);
    });

    const running = await startWebhookWorker(app);
    expect((await postRaw(app, body)).status).toBe(200);
    await vi.waitFor(async () => expect((await eventByBody(body)).status).toBe('PROCESSING'), WAIT);

    // Force-close: the consumer abandons its in-flight job without waiting.
    await running.close(true);
    release();

    // The claimed execution still completes and records its outcome.
    await vi.waitFor(async () => expect((await eventByBody(body)).status).toBe('PROCESSED'), WAIT);
    expect((await eventByBody(body)).attemptCount).toBe(1);
    expect(await messageCount(workspace.organizationId)).toBe(1);
  });

  it('9b. a crash after the claim (no outcome recorded) leaves a stale claim that the sweep recovers through the queue', async () => {
    const workspace = await connectedWorkspace();
    const body = inboundBody(workspace.phoneNumberId, 'Crashed after claim');
    const internals = service as unknown as { markProcessed: () => Promise<unknown>; recordFailure: () => Promise<unknown> };
    vi.spyOn(internals, 'markProcessed').mockRejectedValueOnce(new Error('process died'));
    vi.spyOn(internals, 'recordFailure').mockRejectedValueOnce(new Error('process died'));
    const running = await worker();

    expect((await postRaw(app, body)).status).toBe(200);
    const { id } = await eventByBody(body);
    await vi.waitFor(() => expect(outcomesFor([running], id)).toEqual(['failed']), WAIT);
    const dangling = await eventByBody(body);
    expect(dangling.status).toBe('PROCESSING');
    expect(dangling.claimToken).toBeTruthy();

    // Live claim: nothing re-schedules it. (Scoped to this event — the sweep
    // is platform-wide and the shared test database may hold other due rows.)
    await service.enqueueRecoverableEvents();
    expect(await jobsForEvent(id)).toHaveLength(0);

    // Claim expires: the sweep queues it and a job recovers it.
    await getPrisma(app).metaWebhookEvent.update({
      where: { id },
      data: { claimedAt: new Date(Date.now() - WEBHOOK_PROCESSING_LEASE_MS - 1_000) },
    });
    expect((await service.enqueueRecoverableEvents()).stranded).toBeGreaterThanOrEqual(1);
    await vi.waitFor(async () => expect((await eventByBody(body)).status).toBe('PROCESSED'), WAIT);
    const event = await eventByBody(body);
    expect(event.attemptCount).toBe(2);
    expect(event.claimToken).toBeNull();
    expect(await messageCount(workspace.organizationId)).toBe(1);
  });

  // ----------------------------------------------------------------- 10
  it('10. an ordinary processing failure is recorded in the database with backoff — not retried by BullMQ', async () => {
    const workspace = await connectedWorkspace();
    const body = inboundBody(workspace.phoneNumberId, 'Fails once');
    spyProcessEvent().mockRejectedValueOnce(new Error('Simulated transient database failure.'));
    const running = await worker();

    const before = Date.now();
    expect((await postRaw(app, body)).status).toBe(200);
    const { id } = await eventByBody(body);
    await vi.waitFor(() => expect(outcomesFor([running], id)).toEqual(['failed']), WAIT);

    const failed = await eventByBody(body);
    expect(failed.status).toBe('FAILED');
    expect(failed.attemptCount).toBe(1);
    expect(failed.safeErrorMessage).toMatch(/simulated transient/i);
    // First backoff step (1 minute), owned by the database.
    expect(failed.nextAttemptAt!.getTime()).toBeGreaterThanOrEqual(before + 55_000);
    expect(failed.nextAttemptAt!.getTime()).toBeLessThanOrEqual(Date.now() + 65_000);
    // The job itself succeeded, so BullMQ neither failed nor re-queued it.
    expect(running.failed).toHaveLength(0);
    expect(await jobsForEvent(id)).toHaveLength(0);

    // Backoff elapses -> sweep -> job -> recovered.
    await getPrisma(app).metaWebhookEvent.update({ where: { id }, data: { nextAttemptAt: new Date(Date.now() - 1_000) } });
    await service.enqueueRecoverableEvents();
    await vi.waitFor(async () => expect((await eventByBody(body)).status).toBe('PROCESSED'), WAIT);
    expect((await eventByBody(body)).attemptCount).toBe(2);
    expect(await messageCount(workspace.organizationId)).toBe(1);
  });

  // ----------------------------------------------------------------- 11
  it('11. retry exhaustion ends ABANDONED after the attempt budget, and nothing schedules it again', async () => {
    const workspace = await connectedWorkspace();
    const body = inboundBody(workspace.phoneNumberId, 'Always fails');
    spyProcessEvent().mockRejectedValue(new Error('Permanently broken payload.'));
    const running = await worker();

    expect((await postRaw(app, body)).status).toBe(200);
    const { id } = await eventByBody(body);

    for (let attempt = 1; attempt <= WEBHOOK_MAX_ATTEMPTS; attempt += 1) {
      await vi.waitFor(async () => expect((await eventByBody(body)).attemptCount).toBe(attempt), WAIT);
      await vi.waitFor(async () => expect((await eventByBody(body)).status).not.toBe('PROCESSING'), WAIT);
      // Wait for BullMQ to finish (and remove) this attempt's job too: while
      // it is still active, an add with the same deterministic id is ignored.
      // In production the next sweep simply retries; here it would stall.
      await vi.waitFor(() => expect(outcomesFor([running], id)).toHaveLength(attempt), WAIT);
      if (attempt < WEBHOOK_MAX_ATTEMPTS) {
        await getPrisma(app).metaWebhookEvent.update({ where: { id }, data: { nextAttemptAt: new Date(Date.now() - 1_000) } });
        await service.enqueueRecoverableEvents();
      }
    }

    const abandoned = await eventByBody(body);
    expect(abandoned.status).toBe('ABANDONED');
    expect(abandoned.attemptCount).toBe(WEBHOOK_MAX_ATTEMPTS);
    expect(abandoned.nextAttemptAt).toBeNull();
    await vi.waitFor(() => expect(outcomesFor([running], id)).toHaveLength(WEBHOOK_MAX_ATTEMPTS), WAIT);
    expect(outcomesFor([running], id)).toEqual(['abandoned', 'failed', 'failed', 'failed', 'failed']);

    await service.enqueueRecoverableEvents();
    expect(await jobsForEvent(id)).toHaveLength(0);
    expect((await postRaw(app, body)).body.status).toBe('duplicate');
    expect(await jobsForEvent(id)).toHaveLength(0);
    expect((await eventByBody(body)).status).toBe('ABANDONED');
  });

  // ----------------------------------------------------------------- 12
  it('12. operator requeue schedules asynchronous processing and does not process inline', async () => {
    const workspace = await connectedWorkspace();
    const body = inboundBody(workspace.phoneNumberId, 'Requeued by an operator');
    const stored = await insertStoredEvent(body, workspace.phoneNumberId, {
      status: 'ABANDONED',
      attemptCount: WEBHOOK_MAX_ATTEMPTS,
      safeErrorMessage: 'Permanently broken payload.',
    });
    const spy = spyProcessEvent();

    const result = await app.get(OpsService).requeueWebhookEvent(stored.id);
    expect(result.status).toBe('FAILED');
    expect(spy).not.toHaveBeenCalled();
    const requeued = await eventByBody(body);
    expect(requeued.status).toBe('FAILED');
    expect(requeued.attemptCount).toBe(0);
    expect(await jobsForEvent(stored.id)).toHaveLength(1);

    await worker();
    await vi.waitFor(async () => expect((await eventByBody(body)).status).toBe('PROCESSED'), WAIT);
    expect(callsFor(spy, stored.id)).toBe(1);
    expect((await eventByBody(body)).attemptCount).toBe(1);
    expect(await messageCount(workspace.organizationId)).toBe(1);
  });

  // ----------------------------------------------------------------- 13
  it('13. a forged signature is rejected, queues nothing, and does not recover an existing stranded event', async () => {
    const workspace = await connectedWorkspace();
    const body = inboundBody(workspace.phoneNumberId, 'Only Meta may nudge me');
    const stranded = await insertStoredEvent(body, workspace.phoneNumberId);
    const enqueueSpy = vi.spyOn(app.get(WebhookQueueService), 'enqueue');
    const spy = spyProcessEvent();

    const forged = await postRaw(app, body, `sha256=${'f'.repeat(64)}`);
    expect(forged.status).toBe(401);
    const forgedNew = await postRaw(app, inboundBody(workspace.phoneNumberId, 'never stored'), 'sha256=deadbeef');
    expect(forgedNew.status).toBe(401);

    expect(enqueueSpy).not.toHaveBeenCalled();
    expect(await jobsForEvent(stranded.id)).toHaveLength(0);
    expect((await eventByBody(body)).status).toBe('RECEIVED');
    expect(spy).not.toHaveBeenCalled();
    expect(await getPrisma(app).metaWebhookEvent.count({ where: { metaPhoneNumberId: workspace.phoneNumberId } })).toBe(1);

    // Clean up through the genuine path.
    expect((await postRaw(app, body)).status).toBe(200);
    await worker();
    await vi.waitFor(async () => expect((await eventByBody(body)).status).toBe('PROCESSED'), WAIT);
  });

  // ----------------------------------------------------------------- 15
  it('15. an API restart between durable insert and processing does not lose the event', async () => {
    const workspace = await connectedWorkspace();

    // (a) Stored and enqueued by an API instance that then goes away.
    const enqueuedBody = inboundBody(workspace.phoneNumberId, 'Queued before the restart');
    const previousApi = await createTestApp({ metaClient: fakeMeta });
    expect((await postRaw(previousApi, enqueuedBody)).status).toBe(200);
    await previousApi.close();

    // (b) Stored by an instance that died before it could enqueue at all.
    const strandedBody = inboundBody(workspace.phoneNumberId, 'Stored, never enqueued');
    await insertStoredEvent(strandedBody, workspace.phoneNumberId, {
      receivedAt: new Date(Date.now() - WEBHOOK_RECEIVED_STALE_MS - 1_000),
    });

    // The restarted API (this app) runs its sweep; the worker drains both.
    await service.enqueueRecoverableEvents();
    await worker();
    await vi.waitFor(async () => {
      expect((await eventByBody(enqueuedBody)).status).toBe('PROCESSED');
      expect((await eventByBody(strandedBody)).status).toBe('PROCESSED');
    }, WAIT);
    expect(await messageCount(workspace.organizationId)).toBe(2);
  });

  // ----------------------------------------------------------------- 16
  it('16. enqueueing the same event twice keeps one job, and processing stays correct regardless', async () => {
    const workspace = await connectedWorkspace();
    const body = inboundBody(workspace.phoneNumberId, 'Enqueued twice');
    const stored = await insertStoredEvent(body, workspace.phoneNumberId);
    const queueService = app.get(WebhookQueueService);

    expect(await queueService.enqueue(stored.id)).toBe(true);
    expect(await queueService.enqueue(stored.id)).toBe(true);
    // Optimisation: BullMQ collapsed them.
    expect(await jobsForEvent(stored.id)).toHaveLength(1);
    // Correctness does not depend on that: add one that bypasses it.
    await addUndedupedJob(stored.id, `extra-${stored.id}`);
    const spy = slowProcessEvent(200);

    const running = await worker();
    await vi.waitFor(() => expect(outcomesFor([running], stored.id)).toHaveLength(2), WAIT);
    expect(outcomesFor([running], stored.id)).toEqual(['processed', 'skipped']);
    expect(callsFor(spy, stored.id)).toBe(1);

    // After completion the id is free again: a legitimate later requeue is not blocked.
    expect(await queueService.enqueue(stored.id)).toBe(true);
    await vi.waitFor(() => expect(outcomesFor([running], stored.id)).toHaveLength(3), WAIT);
    expect(outcomesFor([running], stored.id)).toEqual(['processed', 'skipped', 'skipped']);
    expect(callsFor(spy, stored.id)).toBe(1);
    expect(await messageCount(workspace.organizationId)).toBe(1);
  });
});
