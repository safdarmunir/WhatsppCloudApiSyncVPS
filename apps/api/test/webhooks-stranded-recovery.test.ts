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
import { OpsService } from '../src/admin/ops.service';
import { createTestApp, getPrisma, loginAndGetCookie, seedOrgWithUser, selectWorkspace } from './helpers';
import { FakeMetaGraphClient } from './fake-meta-graph-client';
import {
  callProcessEndpoint,
  closeWebhookQueue,
  deliverQueuedJobs,
  getQueuedJob,
} from './webhook-queue-harness';

const APP_SECRET = 'test-meta-app-secret';

function sign(body: string): string {
  return `sha256=${createHmac('sha256', APP_SECRET).update(body).digest('hex')}`;
}

function inboundBody(phoneNumberId: string, waId: string, text: string): string {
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
              contacts: [{ profile: { name: 'Stranded Tester' }, wa_id: waId }],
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

function randomWaId(): string {
  return `1555${randomUUID().replace(/\D/g, '').padEnd(9, '1').slice(0, 9)}`;
}

type ProcessEvent = (eventId: string, payload: unknown, metaPhoneNumberId: string | null) => Promise<void>;

/**
 * Regression suite for webhook events stranded before processing completed
 * (Step 1), running against the asynchronous pipeline (Step 2).
 *
 * The digest row is committed before processing. Previously, if the process
 * died between that insert and recording an outcome, the row stayed RECEIVED
 * forever: the replay sweep only looked at FAILED events, and Meta's retry
 * hit the digest unique index and was acked as a duplicate without being
 * processed.
 *
 * Now ingest stores + enqueues, the sweep enqueues, and only the
 * worker-authenticated execution endpoint claims and processes. The worker's
 * role is played by taking the job off the real queue and calling that
 * endpoint. "Time passing" is reproduced by moving the event's own
 * timestamps into the past — the endpoint always claims against the real
 * clock. "Crashes" are reproduced by writing the exact row state a dead
 * process leaves behind, or by making the outcome-recording writes fail so
 * the claim is left dangling.
 */
describe('Webhook stranded-event recovery: RECEIVED/PROCESSING claims and leases', () => {
  let app: INestApplication;
  let fakeMeta: FakeMetaGraphClient;
  let service: WebhooksService;

  beforeAll(async () => {
    fakeMeta = new FakeMetaGraphClient();
    app = await createTestApp({ metaClient: fakeMeta });
    service = app.get(WebhooksService);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await closeWebhookQueue();
    await app.close();
  });

  function postRaw(body: string, signature = sign(body)) {
    return request(app.getHttpServer())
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
      .send({
        phoneNumberId,
        wabaId,
        accessToken: 'EAAG' + 'x'.repeat(40),
        webhookVerifyToken: 'a-verify-token-value',
      });
    if (res.status !== 200) throw new Error(`connect failed: ${res.status} ${JSON.stringify(res.body)}`);
    return { ...member, phoneNumberId };
  }

  /** The exact row a request leaves behind if it dies right after the insert. */
  function insertStoredEvent(
    body: string,
    phoneNumberId: string,
    data: {
      status?: 'RECEIVED' | 'PROCESSING' | 'ABANDONED';
      receivedAt?: Date;
      attemptCount?: number;
      claimedAt?: Date;
      claimToken?: string;
    } = {},
  ) {
    return getPrisma(app).metaWebhookEvent.create({
      data: {
        eventDigest: digestWebhookPayload(body),
        metaPhoneNumberId: phoneNumberId,
        payload: JSON.parse(body),
        ...data,
      },
    });
  }

  function eventByBody(body: string) {
    return getPrisma(app).metaWebhookEvent.findUniqueOrThrow({ where: { eventDigest: digestWebhookPayload(body) } });
  }

  function backdate(id: string, data: { receivedAt?: Date; claimedAt?: Date; nextAttemptAt?: Date }) {
    return getPrisma(app).metaWebhookEvent.update({ where: { id }, data });
  }

  /** POST, then run the queued job (if ingest enqueued one) the way the worker would. */
  async function postAndDeliver(body: string) {
    const res = await postRaw(body);
    const event = await getPrisma(app).metaWebhookEvent.findUnique({ where: { eventDigest: digestWebhookPayload(body) } });
    const outcome = event ? (await deliverQueuedJobs(app, [event.id]))[event.id] : 'no-event';
    return { res, outcome };
  }

  async function sweepAndDeliver(eventId: string) {
    const sweep = await service.enqueueRecoverableEvents();
    const outcome = (await deliverQueuedJobs(app, [eventId]))[eventId]!;
    return { sweep, outcome };
  }

  function spyProcessEvent() {
    return vi.spyOn(service as unknown as { processEvent: ProcessEvent }, 'processEvent');
  }

  function callsFor(spy: ReturnType<typeof spyProcessEvent>, eventId: string): number {
    return spy.mock.calls.filter((call) => call[0] === eventId).length;
  }

  function messageCount(organizationId: string) {
    return getPrisma(app).message.count({ where: { organizationId } });
  }

  // ------------------------------------------------------------------ 1
  it('1. a normal webhook goes RECEIVED -> (queued) -> PROCESSING -> PROCESSED', async () => {
    const workspace = await connectedWorkspace();
    const body = inboundBody(workspace.phoneNumberId, randomWaId(), 'Hello');
    const spy = spyProcessEvent();

    const res = await postRaw(body);
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('accepted');

    // The request stored and enqueued, and processed nothing.
    const stored = await eventByBody(body);
    expect(stored.status).toBe('RECEIVED');
    expect(stored.attemptCount).toBe(0);
    expect(callsFor(spy, stored.id)).toBe(0);
    expect(await getQueuedJob(stored.id)).toBeTruthy();

    expect((await deliverQueuedJobs(app, [stored.id]))[stored.id]).toBe('processed');

    const event = await eventByBody(body);
    expect(event.status).toBe('PROCESSED');
    expect(event.attemptCount).toBe(1);
    expect(event.processedAt).toBeTruthy();
    expect(event.lastAttemptAt).toBeTruthy();
    // The claim is released on completion.
    expect(event.claimToken).toBeNull();
    expect(event.claimedAt).toBeNull();
    expect(event.nextAttemptAt).toBeNull();
    expect(callsFor(spy, event.id)).toBe(1);
    expect(await messageCount(workspace.organizationId)).toBe(1);
  });

  // ------------------------------------------------------------------ 2
  it('2. a Meta retry of an already PROCESSED event is acked without enqueueing or processing it again', async () => {
    const workspace = await connectedWorkspace();
    const body = inboundBody(workspace.phoneNumberId, randomWaId(), 'Once only');
    const spy = spyProcessEvent();

    expect((await postAndDeliver(body)).outcome).toBe('processed');
    const second = await postAndDeliver(body);
    expect(second.res.status).toBe(200);
    expect(second.res.body.status).toBe('duplicate');
    expect(second.outcome).toBe('not-queued');

    const event = await eventByBody(body);
    expect(event.status).toBe('PROCESSED');
    expect(event.attemptCount).toBe(1);
    expect(callsFor(spy, event.id)).toBe(1);

    // Nor does the sweep schedule it, and a stray job is a no-op.
    expect((await sweepAndDeliver(event.id)).outcome).toBe('not-queued');
    expect(await callProcessEndpoint(app, event.id)).toBe('skipped');
    expect(callsFor(spy, event.id)).toBe(1);
    expect((await eventByBody(body)).attemptCount).toBe(1);
    expect(await messageCount(workspace.organizationId)).toBe(1);
  });

  // ------------------------------------------------------------------ 3
  it('3. an event stored but never enqueued (API died after insert) is enqueued by the sweep and processed', async () => {
    const workspace = await connectedWorkspace();
    const body = inboundBody(workspace.phoneNumberId, randomWaId(), 'Stranded in RECEIVED');
    const stored = await insertStoredEvent(body, workspace.phoneNumberId);
    expect(stored.status).toBe('RECEIVED');
    const spy = spyProcessEvent();

    // Within the stale threshold the sweep leaves it alone — its own job may
    // still be on its way.
    expect((await sweepAndDeliver(stored.id)).outcome).toBe('not-queued');
    expect((await eventByBody(body)).status).toBe('RECEIVED');

    // Past the threshold it is stranded: enqueued, then processed by the job.
    await backdate(stored.id, { receivedAt: new Date(Date.now() - WEBHOOK_RECEIVED_STALE_MS - 1_000) });
    const { sweep, outcome } = await sweepAndDeliver(stored.id);
    expect(sweep.stranded).toBeGreaterThanOrEqual(1);
    expect(outcome).toBe('processed');

    const event = await eventByBody(body);
    expect(event.status).toBe('PROCESSED');
    expect(event.attemptCount).toBe(1);
    expect(event.claimToken).toBeNull();
    expect(callsFor(spy, stored.id)).toBe(1);

    const messages = await getPrisma(app).message.findMany({ where: { organizationId: workspace.organizationId } });
    expect(messages).toHaveLength(1);
    expect(messages[0]!.body).toBe('Stranded in RECEIVED');
  });

  // ------------------------------------------------------------------ 4
  it('4. a crash after the effects were applied but before PROCESSED was recorded is recovered once the lease expires, without duplicating anything', async () => {
    const workspace = await connectedWorkspace();
    const body = inboundBody(workspace.phoneNumberId, randomWaId(), 'Crash mid-flight');
    const internals = service as unknown as { markProcessed: () => Promise<unknown>; recordFailure: () => Promise<unknown> };

    // Processing itself succeeds (the message is committed), then neither
    // outcome write can reach the database: the claim is left dangling,
    // exactly as if the process had died at that point.
    vi.spyOn(internals, 'markProcessed').mockRejectedValueOnce(new Error('Connection terminated unexpectedly'));
    vi.spyOn(internals, 'recordFailure').mockRejectedValueOnce(new Error('Connection terminated unexpectedly'));

    const first = await postAndDeliver(body);
    expect(first.res.status).toBe(200);

    const dangling = await eventByBody(body);
    expect(dangling.status).toBe('PROCESSING');
    expect(dangling.attemptCount).toBe(1);
    expect(dangling.claimToken).toBeTruthy();
    expect(await messageCount(workspace.organizationId)).toBe(1);
    vi.restoreAllMocks();

    const spy = spyProcessEvent();

    // While the lease is live, neither a Meta retry nor the sweep schedules
    // it, and a stray job cannot take it — it could genuinely still be in flight.
    const retry = await postAndDeliver(body);
    expect(retry.res.body.status).toBe('duplicate');
    expect(retry.outcome).toBe('not-queued');
    expect((await sweepAndDeliver(dangling.id)).outcome).toBe('not-queued');
    expect(await callProcessEndpoint(app, dangling.id)).toBe('skipped');
    expect(callsFor(spy, dangling.id)).toBe(0);
    expect((await eventByBody(body)).status).toBe('PROCESSING');

    // Lease expired -> recovered through the queue.
    await backdate(dangling.id, { claimedAt: new Date(Date.now() - WEBHOOK_PROCESSING_LEASE_MS - 1_000) });
    const { sweep, outcome } = await sweepAndDeliver(dangling.id);
    expect(sweep.stranded).toBeGreaterThanOrEqual(1);
    expect(outcome).toBe('processed');

    const event = await eventByBody(body);
    expect(event.status).toBe('PROCESSED');
    expect(event.attemptCount).toBe(2);
    expect(event.claimToken).toBeNull();
    expect(event.claimedAt).toBeNull();
    expect(callsFor(spy, dangling.id)).toBe(1);

    // Re-processing was idempotent.
    expect(await messageCount(workspace.organizationId)).toBe(1);
    const conversation = await getPrisma(app).conversation.findFirst({ where: { organizationId: workspace.organizationId } });
    expect(conversation?.unreadCount).toBe(1);
  });

  it('4b. an ordinary processing failure is scheduled for retry with backoff, and retried', async () => {
    const workspace = await connectedWorkspace();
    const body = inboundBody(workspace.phoneNumberId, randomWaId(), 'Fails then works');
    spyProcessEvent().mockRejectedValueOnce(new Error('Simulated transient database failure.'));

    expect((await postAndDeliver(body)).outcome).toBe('failed');
    const failed = await eventByBody(body);
    expect(failed.status).toBe('FAILED');
    expect(failed.attemptCount).toBe(1);
    expect(failed.nextAttemptAt!.getTime()).toBeGreaterThan(Date.now());
    expect(failed.claimToken).toBeNull();
    expect(failed.claimedAt).toBeNull();
    expect(await messageCount(workspace.organizationId)).toBe(0);
    vi.restoreAllMocks();

    await backdate(failed.id, { nextAttemptAt: new Date(Date.now() - 1_000) });
    expect((await sweepAndDeliver(failed.id)).outcome).toBe('processed');
    const event = await eventByBody(body);
    expect(event.status).toBe('PROCESSED');
    expect(event.attemptCount).toBe(2);
    expect(await messageCount(workspace.organizationId)).toBe(1);
  });

  it('4c. a processor whose lease expired and was re-claimed cannot overwrite the new owner\'s outcome', async () => {
    const workspace = await connectedWorkspace();
    const body = inboundBody(workspace.phoneNumberId, randomWaId(), 'Slow original');

    let releaseOriginal!: (error: Error) => void;
    const originalBlocked = new Promise<void>((_resolve, reject) => {
      releaseOriginal = reject;
    });
    // First execution hangs until released, then fails. Later ones are real.
    const spy = spyProcessEvent().mockImplementationOnce(() => originalBlocked);

    expect((await postRaw(body)).status).toBe(200);
    const { id } = await eventByBody(body);
    await (await getQueuedJob(id))?.remove();

    const inflight = callProcessEndpoint(app, id);
    await vi.waitFor(async () => {
      expect((await eventByBody(body)).status).toBe('PROCESSING');
    });

    // Its lease expires; the sweep schedules a new job, which takes it over.
    await backdate(id, { claimedAt: new Date(Date.now() - WEBHOOK_PROCESSING_LEASE_MS - 1_000) });
    expect((await sweepAndDeliver(id)).outcome).toBe('processed');
    const taken = await eventByBody(body);
    expect(taken.status).toBe('PROCESSED');
    expect(taken.attemptCount).toBe(2);

    // The original attempt now fails. Its FAILED write is fenced by its own,
    // superseded claim token, so it must not clobber PROCESSED.
    releaseOriginal(new Error('Original attempt failed late.'));
    expect(await inflight).toBe('superseded');

    const final = await eventByBody(body);
    expect(final.status).toBe('PROCESSED');
    expect(final.attemptCount).toBe(2);
    expect(final.safeErrorMessage).toBeNull();
    expect(final.nextAttemptAt).toBeNull();
    expect(callsFor(spy, final.id)).toBe(2);
    expect(await messageCount(workspace.organizationId)).toBe(1);
  });

  // ------------------------------------------------------------------ 5
  it('5. a Meta retry that arrives while the event is still RECEIVED makes sure it is queued — and does not process it inline', async () => {
    const workspace = await connectedWorkspace();
    const body = inboundBody(workspace.phoneNumberId, randomWaId(), 'Retry rescues me');
    // Fresh and never enqueued (its job was lost): not yet stale for the sweep.
    const stored = await insertStoredEvent(body, workspace.phoneNumberId);
    expect(await getQueuedJob(stored.id)).toBeFalsy();
    const spy = spyProcessEvent();

    const res = await postRaw(body);
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('duplicate');

    // Scheduled, not executed by the request.
    expect(callsFor(spy, stored.id)).toBe(0);
    expect((await eventByBody(body)).status).toBe('RECEIVED');
    expect(await getQueuedJob(stored.id)).toBeTruthy();

    expect((await deliverQueuedJobs(app, [stored.id]))[stored.id]).toBe('processed');
    const event = await eventByBody(body);
    expect(event.status).toBe('PROCESSED');
    expect(event.attemptCount).toBe(1);
    expect(callsFor(spy, stored.id)).toBe(1);

    const messages = await getPrisma(app).message.findMany({ where: { organizationId: workspace.organizationId } });
    expect(messages).toHaveLength(1);
    expect(messages[0]!.body).toBe('Retry rescues me');
  });

  it('5b. a retry with an invalid signature cannot schedule or recover a stranded event', async () => {
    const workspace = await connectedWorkspace();
    const body = inboundBody(workspace.phoneNumberId, randomWaId(), 'Signed only');
    const stored = await insertStoredEvent(body, workspace.phoneNumberId);
    const spy = spyProcessEvent();

    const forged = await postRaw(body, `sha256=${'0'.repeat(64)}`);
    expect(forged.status).toBe(401);
    expect((await eventByBody(body)).status).toBe('RECEIVED');
    expect(await getQueuedJob(stored.id)).toBeFalsy();
    expect(callsFor(spy, stored.id)).toBe(0);

    // Clean up with a genuine retry so no stranded row outlives this test.
    expect((await postAndDeliver(body)).outcome).toBe('processed');
    expect((await eventByBody(body)).status).toBe('PROCESSED');
  });

  // ------------------------------------------------------------------ 6
  it('6. concurrent sweeps, Meta retries and duplicate jobs racing for one stranded event process it exactly once', async () => {
    const workspace = await connectedWorkspace();
    const body = inboundBody(workspace.phoneNumberId, randomWaId(), 'Contended');
    const stored = await insertStoredEvent(body, workspace.phoneNumberId, {
      receivedAt: new Date(Date.now() - WEBHOOK_RECEIVED_STALE_MS - 60_000),
    });

    // Every scheduler at once: all of them collapse into one queued job.
    const [, , retryA, retryB] = await Promise.all([
      service.enqueueRecoverableEvents(),
      service.enqueueRecoverableEvents(),
      postRaw(body).then((res) => res),
      postRaw(body).then((res) => res),
    ]);
    expect(retryA.status).toBe(200);
    expect(retryB.status).toBe(200);
    const job = await getQueuedJob(stored.id);
    expect(job).toBeTruthy();
    await job!.remove();

    // Slow processing down so every duplicate delivery attempts its claim
    // while the winner is still mid-flight.
    const internals = service as unknown as { processEvent: ProcessEvent };
    const realProcessEvent = internals.processEvent.bind(service);
    const spy = vi.spyOn(internals, 'processEvent').mockImplementation(async (...args) => {
      await new Promise((resolve) => setTimeout(resolve, 300));
      return realProcessEvent(...args);
    });

    const outcomes = await Promise.all([
      callProcessEndpoint(app, stored.id),
      callProcessEndpoint(app, stored.id),
      callProcessEndpoint(app, stored.id),
    ]);
    expect(outcomes.sort()).toEqual(['processed', 'skipped', 'skipped']);
    expect(callsFor(spy, stored.id)).toBe(1);

    const event = await eventByBody(body);
    expect(event.status).toBe('PROCESSED');
    // Exactly one claim succeeded.
    expect(event.attemptCount).toBe(1);
    expect(await messageCount(workspace.organizationId)).toBe(1);
  });

  it('6b. two simultaneous first deliveries of the same payload enqueue one job and process it exactly once', async () => {
    const workspace = await connectedWorkspace();
    const body = inboundBody(workspace.phoneNumberId, randomWaId(), 'Double delivery');
    const spy = spyProcessEvent();

    const responses = await Promise.all([postRaw(body).then((res) => res), postRaw(body).then((res) => res)]);
    expect(responses.map((res) => res.status)).toEqual([200, 200]);
    expect(responses.map((res) => res.body.status).sort()).toEqual(['accepted', 'duplicate']);

    const { id } = await eventByBody(body);
    expect(callsFor(spy, id)).toBe(0);
    expect((await deliverQueuedJobs(app, [id]))[id]).toBe('processed');
    expect((await deliverQueuedJobs(app, [id]))[id]).toBe('not-queued');

    const event = await eventByBody(body);
    expect(event.status).toBe('PROCESSED');
    expect(event.attemptCount).toBe(1);
    expect(callsFor(spy, id)).toBe(1);
    expect(await messageCount(workspace.organizationId)).toBe(1);
  });

  // ------------------------------------------------------------------ 7
  it('7. FAILED recovery still honours backoff for the sweep, Meta retries, and stray jobs', async () => {
    const workspace = await connectedWorkspace();
    const body = inboundBody(workspace.phoneNumberId, randomWaId(), 'Backoff respected');
    spyProcessEvent().mockRejectedValueOnce(new Error('Simulated transient database failure.'));
    expect((await postAndDeliver(body)).outcome).toBe('failed');
    vi.restoreAllMocks();

    const failed = await eventByBody(body);
    expect(failed.status).toBe('FAILED');
    const spy = spyProcessEvent();

    // Not yet due: a Meta retry is acked but does not jump the backoff…
    const retry = await postAndDeliver(body);
    expect(retry.res.body.status).toBe('duplicate');
    expect(retry.outcome).toBe('not-queued');
    // …neither does the sweep…
    expect((await sweepAndDeliver(failed.id)).outcome).toBe('not-queued');
    // …and a job that exists anyway cannot claim it early.
    expect(await callProcessEndpoint(app, failed.id)).toBe('skipped');
    expect(callsFor(spy, failed.id)).toBe(0);
    const stillFailed = await eventByBody(body);
    expect(stillFailed.status).toBe('FAILED');
    expect(stillFailed.attemptCount).toBe(1);

    // Due: enqueued and recovered.
    await backdate(failed.id, { nextAttemptAt: new Date(Date.now() - 1_000) });
    const { sweep, outcome } = await sweepAndDeliver(failed.id);
    expect(sweep.enqueued).toBeGreaterThanOrEqual(1);
    expect(outcome).toBe('processed');
    const event = await eventByBody(body);
    expect(event.status).toBe('PROCESSED');
    expect(event.attemptCount).toBe(2);
    expect(callsFor(spy, failed.id)).toBe(1);
    expect(await messageCount(workspace.organizationId)).toBe(1);
  });

  // ------------------------------------------------------------------ 8
  it('8. an ABANDONED event is never scheduled by the sweep or Meta retries, and a stray job cannot revive it', async () => {
    const workspace = await connectedWorkspace();
    const body = inboundBody(workspace.phoneNumberId, randomWaId(), 'Never works');
    spyProcessEvent().mockRejectedValue(new Error('Permanently broken payload.'));

    await postAndDeliver(body);
    const { id } = await eventByBody(body);
    // Walk it through its whole budget.
    for (let i = 1; i <= WEBHOOK_MAX_ATTEMPTS + 2; i += 1) {
      await getPrisma(app).metaWebhookEvent.updateMany({
        where: { id, status: 'FAILED' },
        data: { nextAttemptAt: new Date(Date.now() - 1_000) },
      });
      await sweepAndDeliver(id);
    }
    vi.restoreAllMocks();

    const abandoned = await eventByBody(body);
    expect(abandoned.status).toBe('ABANDONED');
    expect(abandoned.attemptCount).toBe(WEBHOOK_MAX_ATTEMPTS);
    expect(abandoned.nextAttemptAt).toBeNull();
    expect(abandoned.claimToken).toBeNull();
    expect(abandoned.safeErrorMessage).toMatch(/permanently broken/i);

    const spy = spyProcessEvent();
    const retry = await postAndDeliver(body);
    expect(retry.res.body.status).toBe('duplicate');
    expect(retry.outcome).toBe('not-queued');
    expect((await sweepAndDeliver(id)).outcome).toBe('not-queued');
    expect(await callProcessEndpoint(app, id)).toBe('skipped');
    expect(callsFor(spy, id)).toBe(0);

    const after = await eventByBody(body);
    expect(after.status).toBe('ABANDONED');
    expect(after.attemptCount).toBe(WEBHOOK_MAX_ATTEMPTS);
    expect(await messageCount(workspace.organizationId)).toBe(0);
  });

  it('8b. an event whose final attempt crashed is ABANDONED by the sweep rather than re-claimed forever', async () => {
    const workspace = await connectedWorkspace();
    const body = inboundBody(workspace.phoneNumberId, randomWaId(), 'Crashes the process');
    // A payload that kills the processor every time ends up here: budget
    // spent, last claim dangling. recordFailure never ran to abandon it.
    const stored = await insertStoredEvent(body, workspace.phoneNumberId, {
      status: 'PROCESSING',
      attemptCount: WEBHOOK_MAX_ATTEMPTS,
      claimedAt: new Date(Date.now() - WEBHOOK_PROCESSING_LEASE_MS - 60_000),
      claimToken: randomUUID(),
    });
    const spy = spyProcessEvent();

    const { sweep, outcome } = await sweepAndDeliver(stored.id);
    expect(sweep.abandoned).toBeGreaterThanOrEqual(1);
    expect(outcome).toBe('not-queued');

    const event = await eventByBody(body);
    expect(event.status).toBe('ABANDONED');
    expect(event.attemptCount).toBe(WEBHOOK_MAX_ATTEMPTS);
    expect(event.claimToken).toBeNull();
    expect(event.claimedAt).toBeNull();
    // Observable: an operator sees why.
    expect(event.safeErrorMessage).toMatch(/did not complete within its lease/i);
    expect(callsFor(spy, stored.id)).toBe(0);

    expect((await postAndDeliver(body)).outcome).toBe('not-queued');
    expect((await sweepAndDeliver(stored.id)).outcome).toBe('not-queued');
    expect(callsFor(spy, stored.id)).toBe(0);
    expect((await eventByBody(body)).status).toBe('ABANDONED');
  });

  it('8c. an ABANDONED event only returns to processing through a deliberate operator requeue, which schedules rather than processes', async () => {
    const workspace = await connectedWorkspace();
    const body = inboundBody(workspace.phoneNumberId, randomWaId(), 'Operator rescued');
    const stored = await insertStoredEvent(body, workspace.phoneNumberId, {
      status: 'ABANDONED',
      attemptCount: WEBHOOK_MAX_ATTEMPTS,
    });
    const spy = spyProcessEvent();

    await app.get(OpsService).requeueWebhookEvent(stored.id);

    // Requeue returned without running anything; a job is waiting.
    expect(callsFor(spy, stored.id)).toBe(0);
    const requeued = await eventByBody(body);
    expect(requeued.status).toBe('FAILED');
    expect(requeued.attemptCount).toBe(0);
    expect(await getQueuedJob(stored.id)).toBeTruthy();

    expect((await deliverQueuedJobs(app, [stored.id]))[stored.id]).toBe('processed');
    const event = await eventByBody(body);
    expect(event.status).toBe('PROCESSED');
    expect(event.attemptCount).toBe(1);
    expect(callsFor(spy, stored.id)).toBe(1);
    expect(await messageCount(workspace.organizationId)).toBe(1);
  });
});
