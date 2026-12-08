import { createHmac, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import type { INestApplication } from '@nestjs/common';
import { WebhooksService, WEBHOOK_MAX_ATTEMPTS } from '../src/webhooks/webhooks.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { createTestApp, getPrisma, loginAndGetCookie, seedOrgWithUser, selectWorkspace } from './helpers';
import { FakeMetaGraphClient } from './fake-meta-graph-client';
import {
  callProcessEndpoint,
  closeWebhookQueue,
  deliverQueuedJobForBody,
  deliverQueuedJobs,
  getQueuedJob,
} from './webhook-queue-harness';

const APP_SECRET = 'test-meta-app-secret';

function sign(body: string): string {
  return `sha256=${createHmac('sha256', APP_SECRET).update(body).digest('hex')}`;
}

function inboundPayload(phoneNumberId: string, waId: string, text: string, messageId = `wamid.${randomUUID()}`) {
  return {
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
              contacts: [{ profile: { name: 'Replay Tester' }, wa_id: waId }],
              messages: [
                { from: waId, id: messageId, timestamp: `${Math.floor(Date.now() / 1000)}`, type: 'text', text: { body: text } },
              ],
            },
          },
        ],
      },
    ],
  };
}

/**
 * Phase 2 regression suite for webhook durability.
 *
 * Audit M-01: the dedup digest row was committed before processing, so when
 * processing failed the event went FAILED, the API still returned 200, and
 * Meta's retry was discarded as a duplicate — with nothing anywhere
 * reprocessing FAILED events. A transient database error therefore lost an
 * inbound customer message permanently.
 *
 * Processing is asynchronous (Step 2): ingest stores and enqueues, the
 * recovery sweep only enqueues, and the worker-only execution endpoint claims
 * and processes. These tests drive that pipeline with the real queue; "time
 * passing" is reproduced by moving the event's own timestamps into the past,
 * because the execution endpoint always claims against the real clock.
 */
describe('Webhook durability: replay, idempotency and transactional inbound (Phase 2)', () => {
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

  /** Signed delivery followed by the worker's step (running the queued job). */
  async function postWebhook(payload: unknown) {
    const body = JSON.stringify(payload);
    const res = await request(app.getHttpServer())
      .post('/webhooks/meta/whatsapp')
      .set('content-type', 'application/json')
      .set('x-hub-signature-256', sign(body))
      .send(body);
    if (res.status === 200) await deliverQueuedJobForBody(app, body);
    return res;
  }

  /** Makes a FAILED event's backoff elapse, as the passage of time would. */
  function makeDue(eventId: string) {
    return getPrisma(app).metaWebhookEvent.updateMany({
      where: { id: eventId, status: 'FAILED' },
      data: { nextAttemptAt: new Date(Date.now() - 1_000) },
    });
  }

  /** One recovery cycle for these events: sweep enqueues, the worker step runs the jobs. */
  async function sweepAndDeliver(eventIds: string[]) {
    const sweep = await app.get(WebhooksService).enqueueRecoverableEvents();
    const outcomes = await deliverQueuedJobs(app, eventIds);
    return { sweep, outcomes };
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
    return { ...member, cookie, phoneNumberId };
  }

  // ---------------------------------------------------------------- K
  it('K. a failed webhook event is scheduled for replay and later recovered', async () => {
    const workspace = await connectedWorkspace();
    const prisma = getPrisma(app);
    const waId = `1555${randomUUID().replace(/\D/g, '').padEnd(9, '3').slice(0, 9)}`;
    const payload = inboundPayload(workspace.phoneNumberId, waId, 'Recover me');

    // Force the first processing attempt to fail after the digest row is
    // already committed — precisely the window that used to lose the event.
    const service = app.get(WebhooksService);
    const processSpy = vi
      .spyOn(service as unknown as { processEvent: (...args: unknown[]) => Promise<void> }, 'processEvent')
      .mockRejectedValueOnce(new Error('Simulated transient database failure.'));

    const res = await postWebhook(payload);
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('accepted');

    const failed = await prisma.metaWebhookEvent.findFirst({
      where: { metaPhoneNumberId: workspace.phoneNumberId },
      orderBy: { receivedAt: 'desc' },
    });
    expect(failed?.status).toBe('FAILED');
    expect(failed?.attemptCount).toBe(1);
    // Scheduled for a retry rather than abandoned.
    expect(failed?.nextAttemptAt).toBeTruthy();
    expect(failed?.safeErrorMessage).toMatch(/simulated transient/i);

    // No message was stored by the failed attempt.
    expect(await prisma.message.count({ where: { organizationId: workspace.organizationId } })).toBe(0);

    processSpy.mockRestore();

    // Backoff has elapsed -> the sweep enqueues it and the job succeeds.
    await makeDue(failed!.id);
    const { sweep, outcomes } = await sweepAndDeliver([failed!.id]);
    expect(sweep.enqueued).toBeGreaterThanOrEqual(1);
    expect(outcomes[failed!.id]).toBe('processed');

    const recoveredEvent = await prisma.metaWebhookEvent.findUnique({ where: { id: failed!.id } });
    expect(recoveredEvent?.status).toBe('PROCESSED');
    expect(recoveredEvent?.nextAttemptAt).toBeNull();

    // The inbound message that would previously have been lost forever.
    const messages = await prisma.message.findMany({ where: { organizationId: workspace.organizationId } });
    expect(messages).toHaveLength(1);
    expect(messages[0]!.body).toBe('Recover me');
  });

  it('K1a. replays an event whose next_attempt_at was written by SQL at microsecond precision', async () => {
    // Regression: the claim used to compare nextAttemptAt for exact equality
    // against the value just read through Prisma. Postgres stores
    // TIMESTAMPTZ(6) (microseconds); a JS Date carries milliseconds. Any row
    // whose timestamp came from SQL rather than Prisma therefore read back
    // truncated (.876814 -> .876) and could never match its own stored value,
    // so the claim matched 0 rows on every pass: the event was found by every
    // sweep, replayed by none, and never abandoned either.
    //
    // This is not hypothetical — the Phase 2 migration backfills exactly this
    // way (`SET next_attempt_at = NOW()` in
    // 20260909120100_phase2_dispatch_claims_and_replay), so on the first
    // production deploy every already-FAILED event would have been stranded
    // permanently. That backlog is precisely what replay exists to drain.
    const workspace = await connectedWorkspace();
    const prisma = getPrisma(app);
    const waId = `1555${randomUUID().replace(/\D/g, '').padEnd(9, '4').slice(0, 9)}`;
    const payload = inboundPayload(workspace.phoneNumberId, waId, 'Backfilled row');

    const service = app.get(WebhooksService);
    const processSpy = vi
      .spyOn(service as unknown as { processEvent: (...args: unknown[]) => Promise<void> }, 'processEvent')
      .mockRejectedValueOnce(new Error('Simulated transient database failure.'));
    expect((await postWebhook(payload)).status).toBe(200);
    processSpy.mockRestore();

    const failed = await prisma.metaWebhookEvent.findFirst({
      where: { metaPhoneNumberId: workspace.phoneNumberId },
      orderBy: { receivedAt: 'desc' },
    });
    expect(failed?.status).toBe('FAILED');

    // Rewrite the timestamp the way the migration does: in SQL, so it keeps
    // sub-millisecond precision that a JS Date cannot represent.
    await prisma.$executeRawUnsafe(
      `UPDATE "meta_webhook_events" SET "next_attempt_at" = NOW() - interval '1 minute' WHERE "id" = $1::uuid`,
      failed!.id,
    );
    const [{ micros }] = await prisma.$queryRawUnsafe<Array<{ micros: number }>>(
      `SELECT (EXTRACT(MICROSECONDS FROM "next_attempt_at")::int % 1000) AS micros
         FROM "meta_webhook_events" WHERE "id" = $1::uuid`,
      failed!.id,
    );
    // Guard the guard: if this is 0 the row has no sub-ms component and the
    // test would pass vacuously against the old code.
    expect(Number(micros)).toBeGreaterThan(0);

    const { sweep, outcomes } = await sweepAndDeliver([failed!.id]);
    expect(sweep.enqueued).toBeGreaterThanOrEqual(1);
    expect(outcomes[failed!.id]).toBe('processed');

    const recovered = await prisma.metaWebhookEvent.findUnique({ where: { id: failed!.id } });
    expect(recovered?.status).toBe('PROCESSED');
    expect(recovered?.nextAttemptAt).toBeNull();
    expect(await prisma.message.count({ where: { organizationId: workspace.organizationId } })).toBe(1);
  });

  it('K1b. two concurrent sweeps and two concurrent jobs for a due event process it exactly once', async () => {
    // The sweep only enqueues, so concurrent sweeps must collapse to one job,
    // and even duplicate jobs must collapse to one claim.
    const workspace = await connectedWorkspace();
    const prisma = getPrisma(app);
    const waId = `1555${randomUUID().replace(/\D/g, '').padEnd(9, '5').slice(0, 9)}`;
    const payload = inboundPayload(workspace.phoneNumberId, waId, 'Claim me once');

    const service = app.get(WebhooksService);
    const processSpy = vi
      .spyOn(service as unknown as { processEvent: (...args: unknown[]) => Promise<void> }, 'processEvent')
      .mockRejectedValueOnce(new Error('Simulated transient database failure.'));
    expect((await postWebhook(payload)).status).toBe(200);
    processSpy.mockRestore();

    const failed = await prisma.metaWebhookEvent.findFirst({
      where: { metaPhoneNumberId: workspace.phoneNumberId },
      orderBy: { receivedAt: 'desc' },
    });
    expect(failed?.status).toBe('FAILED');
    await makeDue(failed!.id);

    await Promise.all([service.enqueueRecoverableEvents(), service.enqueueRecoverableEvents()]);
    // One job, not two — the deterministic job id deduplicates.
    const job = await getQueuedJob(failed!.id);
    expect(job).toBeTruthy();
    await job!.remove();

    // Even if two deliveries of it race, the database claim admits one.
    const outcomes = await Promise.all([
      callProcessEndpoint(app, failed!.id),
      callProcessEndpoint(app, failed!.id),
    ]);
    expect(outcomes.sort()).toEqual(['processed', 'skipped']);

    // And the message was stored exactly once.
    const messages = await prisma.message.findMany({ where: { organizationId: workspace.organizationId } });
    expect(messages).toHaveLength(1);
    expect(messages[0]!.body).toBe('Claim me once');
  });

  it('K2. replay does not duplicate a message that a previous attempt already stored', async () => {
    const workspace = await connectedWorkspace();
    const prisma = getPrisma(app);
    const waId = `1555${randomUUID().replace(/\D/g, '').padEnd(9, '5').slice(0, 9)}`;

    const res = await postWebhook(inboundPayload(workspace.phoneNumberId, waId, 'Stored once'));
    expect(res.status).toBe(200);
    const event = await prisma.metaWebhookEvent.findFirst({
      where: { metaPhoneNumberId: workspace.phoneNumberId },
      orderBy: { receivedAt: 'desc' },
    });
    expect(event?.status).toBe('PROCESSED');

    // Force it back into the replay queue as if the success write had been
    // lost, then replay: the unique metaMessageId keeps it to one message.
    await prisma.metaWebhookEvent.update({
      where: { id: event!.id },
      data: { status: 'FAILED', nextAttemptAt: new Date(Date.now() - 1000), attemptCount: 1 },
    });
    const { outcomes } = await sweepAndDeliver([event!.id]);
    expect(outcomes[event!.id]).toBe('processed');

    const messages = await prisma.message.findMany({ where: { organizationId: workspace.organizationId } });
    expect(messages).toHaveLength(1);
    const conversation = await prisma.conversation.findFirst({ where: { organizationId: workspace.organizationId } });
    // Not double-counted by the replay.
    expect(conversation?.unreadCount).toBe(1);
  });

  it('K3. an event that keeps failing is ABANDONED rather than retried forever', async () => {
    const workspace = await connectedWorkspace();
    const prisma = getPrisma(app);
    const waId = `1555${randomUUID().replace(/\D/g, '').padEnd(9, '7').slice(0, 9)}`;
    const service = app.get(WebhooksService);

    const processSpy = vi
      .spyOn(service as unknown as { processEvent: (...args: unknown[]) => Promise<void> }, 'processEvent')
      .mockRejectedValue(new Error('Permanently broken payload.'));

    await postWebhook(inboundPayload(workspace.phoneNumberId, waId, 'Never works'));
    const event = await prisma.metaWebhookEvent.findFirst({
      where: { metaPhoneNumberId: workspace.phoneNumberId },
      orderBy: { receivedAt: 'desc' },
    });

    // Drive it past the attempt budget.
    for (let i = 0; i < WEBHOOK_MAX_ATTEMPTS + 2; i += 1) {
      await makeDue(event!.id);
      await sweepAndDeliver([event!.id]);
    }

    processSpy.mockRestore();

    const finalEvent = await prisma.metaWebhookEvent.findUnique({ where: { id: event!.id } });
    expect(finalEvent?.status).toBe('ABANDONED');
    expect(finalEvent?.attemptCount).toBe(WEBHOOK_MAX_ATTEMPTS);
    // Visible and no longer scheduled — an operator can find it.
    expect(finalEvent?.nextAttemptAt).toBeNull();
    expect(await getQueuedJob(event!.id)).toBeFalsy();
  });

  // ---------------------------------------------------------------- L
  it('L. a duplicate webhook delivery yields exactly one logical result', async () => {
    const workspace = await connectedWorkspace();
    const prisma = getPrisma(app);
    const waId = `1555${randomUUID().replace(/\D/g, '').padEnd(9, '8').slice(0, 9)}`;
    const payload = inboundPayload(workspace.phoneNumberId, waId, 'Only once');

    const first = await postWebhook(payload);
    expect(first.body.status).toBe('accepted');
    const second = await postWebhook(payload);
    expect(second.body.status).toBe('duplicate');

    const messages = await prisma.message.findMany({ where: { organizationId: workspace.organizationId } });
    expect(messages).toHaveLength(1);
    const conversation = await prisma.conversation.findFirst({ where: { organizationId: workspace.organizationId } });
    expect(conversation?.unreadCount).toBe(1);
  });

  it('L2. the same message id arriving in two differently-shaped payloads still stores one message', async () => {
    const workspace = await connectedWorkspace();
    const prisma = getPrisma(app);
    const waId = `1555${randomUUID().replace(/\D/g, '').padEnd(9, '9').slice(0, 9)}`;
    const messageId = `wamid.${randomUUID()}`;

    // Same message id, different body text -> different digest, so the
    // digest guard does not apply and the unique index is what protects us.
    await postWebhook(inboundPayload(workspace.phoneNumberId, waId, 'First shape', messageId));
    const second = await postWebhook(inboundPayload(workspace.phoneNumberId, waId, 'Second shape', messageId));
    expect(second.body.status).toBe('accepted');

    const messages = await prisma.message.findMany({ where: { organizationId: workspace.organizationId } });
    expect(messages).toHaveLength(1);
    const conversation = await prisma.conversation.findFirst({ where: { organizationId: workspace.organizationId } });
    // The rolled-back duplicate must not have bumped the counter a second time.
    expect(conversation?.unreadCount).toBe(1);
  });

  // ---------------------------------------------------------------- M
  it('M. a partial inbound failure rolls back completely — no orphaned contact or conversation', async () => {
    const workspace = await connectedWorkspace();
    const prisma = getPrisma(app);
    const waId = `1555${randomUUID().replace(/\D/g, '').padEnd(9, '2').slice(0, 9)}`;

    // Run the real transaction body against a real transaction, then throw
    // before it commits. That reproduces "every write succeeded, then the
    // process failed" and forces Postgres to ROLLBACK — mocking an individual
    // model method would not, because the service uses the transaction
    // client (`tx.contact.update`), not this one.
    const realTransaction = prisma.$transaction.bind(prisma);
    const txSpy = vi.spyOn(prisma, '$transaction').mockImplementationOnce(((callback: unknown) =>
      (realTransaction as (fn: unknown) => Promise<unknown>)(async (tx: unknown) => {
        await (callback as (client: unknown) => Promise<unknown>)(tx);
        throw new Error('Simulated failure after the final write, before commit.');
      })) as never);

    const res = await postWebhook(inboundPayload(workspace.phoneNumberId, waId, 'Rolled back'));
    expect(res.status).toBe(200);

    txSpy.mockRestore();

    // Nothing partially persisted.
    expect(await prisma.message.count({ where: { organizationId: workspace.organizationId } })).toBe(0);
    expect(await prisma.conversation.count({ where: { organizationId: workspace.organizationId } })).toBe(0);
    expect(await prisma.contact.count({ where: { organizationId: workspace.organizationId, waId } })).toBe(0);

    // And the event is queued for replay rather than silently lost.
    const event = await prisma.metaWebhookEvent.findFirst({
      where: { metaPhoneNumberId: workspace.phoneNumberId },
      orderBy: { receivedAt: 'desc' },
    });
    expect(event?.status).toBe('FAILED');
    expect(event?.nextAttemptAt).toBeTruthy();

    // Replaying it once due succeeds and persists everything exactly once.
    await makeDue(event!.id);
    const { outcomes } = await sweepAndDeliver([event!.id]);
    expect(outcomes[event!.id]).toBe('processed');
    expect(await prisma.message.count({ where: { organizationId: workspace.organizationId } })).toBe(1);
    expect(await prisma.contact.count({ where: { organizationId: workspace.organizationId, waId } })).toBe(1);
  });

  // ------------------------------------------------------- tenant safety
  it('replay stays tenant-scoped — a recovered event only ever writes into its own workspace', async () => {
    const tenantA = await connectedWorkspace();
    const tenantB = await connectedWorkspace();
    const prisma = getPrisma(app);
    const waId = `1555${randomUUID().replace(/\D/g, '').padEnd(9, '4').slice(0, 9)}`;

    const service = app.get(WebhooksService);
    const processSpy = vi
      .spyOn(service as unknown as { processEvent: (...args: unknown[]) => Promise<void> }, 'processEvent')
      .mockRejectedValueOnce(new Error('Transient failure.'));

    await postWebhook(inboundPayload(tenantA.phoneNumberId, waId, 'Tenant A only'));
    processSpy.mockRestore();

    const event = await prisma.metaWebhookEvent.findFirst({
      where: { metaPhoneNumberId: tenantA.phoneNumberId },
      orderBy: { receivedAt: 'desc' },
    });
    await makeDue(event!.id);
    await sweepAndDeliver([event!.id]);

    // The message landed in tenant A, and tenant B is untouched — routing is
    // by the globally-unique phone_number_id on the connection row, never by
    // anything in the request.
    expect(await prisma.message.count({ where: { organizationId: tenantA.organizationId } })).toBe(1);
    expect(await prisma.message.count({ where: { organizationId: tenantB.organizationId } })).toBe(0);

    const recovered = await prisma.metaWebhookEvent.findUnique({ where: { id: event!.id } });
    expect(recovered?.organizationId).toBe(tenantA.organizationId);
    expect(recovered?.companyId).toBe(tenantA.companyId);
  });

  it('an unsigned webhook is still rejected — replay work did not weaken ingest security', async () => {
    const workspace = await connectedWorkspace();
    const res = await request(app.getHttpServer())
      .post('/webhooks/meta/whatsapp')
      .set('content-type', 'application/json')
      .send(JSON.stringify(inboundPayload(workspace.phoneNumberId, '15551230000', 'nope')));
    expect(res.status).toBe(401);

    const prisma = app.get(PrismaService);
    expect(await prisma.message.count({ where: { organizationId: workspace.organizationId } })).toBe(0);
  });

  it('the execution endpoint is worker-only — it rejects callers without the internal worker secret', async () => {
    const res = await request(app.getHttpServer()).post(`/internal/webhooks/events/${randomUUID()}/process`);
    expect(res.status).toBe(401);
    const forged = await request(app.getHttpServer())
      .post(`/internal/webhooks/events/${randomUUID()}/process`)
      .set('authorization', 'Bearer not-the-worker-secret-at-all');
    expect(forged.status).toBe(401);
  });
});
