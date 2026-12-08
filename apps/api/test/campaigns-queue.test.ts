import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import type { INestApplication } from '@nestjs/common';
import { Queue, Worker } from 'bullmq';
import { queuePrefixFromEnv } from '@cloudvision/shared';
import type { RemoteTemplate, SendMessageResult } from '../src/whatsapp/meta-graph-client';
import { assertValidCustomJobId, buildCampaignTickJobId } from '../src/common/bullmq-jobs';
import {
  CAMPAIGN_QUEUE_NAME,
  CampaignQueueService,
  CampaignTickEnqueueError,
  type CampaignTickJobData,
} from '../src/campaigns/campaign-queue.service';
import { CampaignDispatchService } from '../src/campaigns/campaign-dispatch.service';
import { CampaignRecoveryService } from '../src/campaigns/campaign-recovery.service';
import { WebhookQueueService, buildWebhookJobId } from '../src/webhooks/webhook-queue.service';
// The real consumer code apps/worker runs in production.
import { CAMPAIGN_QUEUE_NAME as WORKER_CAMPAIGN_QUEUE_NAME, processCampaignTick } from '../../worker/src/campaign-queue';
import { callApi } from '../../worker/src/api-client';
import { createTestApp, getPrisma, loginAndGetCookie, seedOrgWithUser, selectWorkspace } from './helpers';
import { FakeMetaGraphClient } from './fake-meta-graph-client';
import { closeWebhookQueue, listen, webhookQueue } from './webhook-queue-harness';

/** Nothing listens here: a real, unreachable Redis for outage tests. */
const UNREACHABLE_REDIS_URL = 'redis://127.0.0.1:6399';
const WAIT = { timeout: 20_000, interval: 100 };

/** Shared fake plus approved templates and unique message ids for real sends. */
class CampaignFakeMeta extends FakeMetaGraphClient {
  public templates: RemoteTemplate[] = [];
  public sends = 0;
  public override async listTemplates(): Promise<RemoteTemplate[]> {
    return this.templates;
  }
  public override async sendTemplateMessage(): Promise<SendMessageResult> {
    this.sends += 1;
    return { metaMessageId: `wamid.${randomUUID()}` };
  }
}

function redisConnection() {
  const url = new URL(process.env.REDIS_URL ?? 'redis://127.0.0.1:6379');
  return { host: url.hostname, port: Number(url.port || 6379), maxRetriesPerRequest: null };
}

/**
 * Campaign dispatch queue reliability (BullMQ job ids + enqueue failures).
 *
 * Before this fix every campaign tick id was `campaign-tick:<c>:<r>:<s>`,
 * which BullMQ 5.x rejects ("Custom Id cannot contain :"), and enqueueTick
 * swallowed the error — so no tick ever reached Redis, and the recovery sweep
 * (which used the same enqueue) could never fix it. The existing campaign
 * suites call processTick directly, which is why none of them noticed.
 *
 * Everything here is real: PostgreSQL, Redis, BullMQ, a BullMQ Worker running
 * apps/worker's own processCampaignTick, and HTTP callbacks into the
 * listening app. Waits poll an observable condition, never a fixed sleep.
 */
describe('Campaign dispatch queue: job ids, enqueue failures and recovery', () => {
  let app: INestApplication;
  let fakeMeta: CampaignFakeMeta;
  let campaignQueue: Queue<CampaignTickJobData>;
  const workers: Worker[] = [];

  beforeAll(async () => {
    fakeMeta = new CampaignFakeMeta();
    app = await createTestApp({ metaClient: fakeMeta });
    campaignQueue = new Queue<CampaignTickJobData>(CAMPAIGN_QUEUE_NAME, {
      connection: redisConnection(),
      prefix: queuePrefixFromEnv(),
    });
    await campaignQueue.obliterate({ force: true });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    while (workers.length > 0) await workers.pop()!.close();
  });

  afterAll(async () => {
    await campaignQueue.obliterate({ force: true });
    await campaignQueue.close();
    await closeWebhookQueue();
    await app.close();
  });

  // ------------------------------------------------------------- fixtures

  async function workspace(target: INestApplication) {
    const prisma = getPrisma(app);
    const member = await seedOrgWithUser(prisma, 'COMPANY_ADMIN');
    const cookie = await loginAndGetCookie(target, member.email);
    await selectWorkspace(target, cookie, member.organizationId, member.companyId);
    const phoneNumberId = randomUUID().replace(/\D/g, '').padEnd(15, '8').slice(0, 15);
    const wabaId = `waba${phoneNumberId}`.slice(0, 15);
    fakeMeta.registerWaba(wabaId, [phoneNumberId]);
    const res = await request(target.getHttpServer())
      .post('/whatsapp/connection/manual')
      .set('Cookie', cookie)
      .send({ phoneNumberId, wabaId, accessToken: 'EAAG' + 'x'.repeat(40), webhookVerifyToken: 'a-verify-token-value' });
    if (res.status !== 200) throw new Error(`connect failed: ${res.status} ${JSON.stringify(res.body)}`);
    return { ...member, cookie };
  }

  /** A DRAFT ready to send: approved template, `recipients` contacts, one per tick at 12/min. */
  async function readyDraft(target: INestApplication, cookie: string, recipients: number) {
    fakeMeta.templates = [
      {
        id: `tpl-${randomUUID()}`,
        name: `promo_${randomUUID().replace(/-/g, '').slice(0, 10)}`,
        language: 'en_US',
        status: 'APPROVED',
        category: 'MARKETING',
        components: [{ type: 'BODY', text: 'Hello there' }],
      },
    ];
    const sync = await request(target.getHttpServer()).post('/templates/sync').set('Cookie', cookie);
    if (sync.status !== 200) throw new Error(`sync failed: ${sync.status}`);
    const templateId = sync.body.templates[0].id as string;

    const rows = Array.from({ length: recipients }, (_, i) => ({
      name: `Person ${i}`,
      phone: `923${randomUUID().replace(/\D/g, '').padEnd(9, '4').slice(0, 9)}`,
    }));
    const imported = await request(target.getHttpServer())
      .post('/contacts/import')
      .set('Cookie', cookie)
      .send({ rows, group: { mode: 'new', name: `Group ${randomUUID()}` }, dryRun: false });
    if (imported.status !== 200) throw new Error(`import failed: ${imported.status}`);

    const draft = await request(target.getHttpServer())
      .post('/campaigns/whatsapp')
      .set('Cookie', cookie)
      .send({ name: `Campaign ${randomUUID()}`, groupId: imported.body.result.groupId });
    const campaignId = draft.body.campaign.id as string;
    // 12/min at a 5s tick interval = exactly one recipient per tick, so a
    // multi-recipient campaign has to chain ticks through the queue.
    const patched = await request(target.getHttpServer())
      .patch(`/campaigns/${campaignId}`)
      .set('Cookie', cookie)
      .send({ templateId, sendRatePerMinute: 12 });
    if (patched.status !== 200) throw new Error(`patch failed: ${patched.status} ${JSON.stringify(patched.body)}`);
    return campaignId;
  }

  function send(target: INestApplication, cookie: string, campaignId: string) {
    return request(target.getHttpServer()).post(`/campaigns/${campaignId}/send`).set('Cookie', cookie);
  }

  function campaign(campaignId: string) {
    return getPrisma(app).campaign.findUniqueOrThrow({ where: { id: campaignId } });
  }

  function countByStatus(campaignId: string, status: string) {
    return getPrisma(app).campaignRecipient.count({ where: { campaignId, status: status as never } });
  }

  async function jobsFor(campaignId: string) {
    const jobs = await campaignQueue.getJobs(['waiting', 'delayed', 'active', 'prioritized']);
    return jobs.filter((job) => job?.data?.campaignId === campaignId);
  }

  /** Leaves only this campaign's jobs, so a worker started next runs nothing else from the shared queue. */
  async function isolateQueueTo(campaignId: string) {
    const jobs = await campaignQueue.getJobs(['waiting', 'delayed', 'prioritized']);
    for (const job of jobs) {
      if (job && job.data?.campaignId !== campaignId) await job.remove();
    }
  }

  /** A real BullMQ consumer running apps/worker's processCampaignTick against this app. */
  async function startCampaignWorker() {
    const baseUrl = await listen(app);
    const completed: string[] = [];
    const failed: string[] = [];
    const worker = new Worker<CampaignTickJobData>(
      CAMPAIGN_QUEUE_NAME,
      (job) => processCampaignTick(job, (path, body) => callApi(baseUrl, process.env.INTERNAL_WORKER_SECRET!, path, body)),
      { connection: redisConnection(), concurrency: 1, prefix: queuePrefixFromEnv() },
    );
    worker.on('completed', (job) => completed.push(String(job.id)));
    worker.on('failed', (job) => failed.push(String(job?.id)));
    worker.on('error', () => {});
    await worker.waitUntilReady();
    workers.push(worker);
    return { worker, completed, failed };
  }

  /** Runs the sweep until this campaign has been handed a new generation (shared-DB backlog tolerant). */
  async function sweepUntilRecovered(recovery: CampaignRecoveryService, campaignId: string, previousRunId: string | null) {
    for (let pass = 0; pass < 20; pass += 1) {
      await recovery.sweep();
      const row = await campaign(campaignId);
      if (row.dispatchRunId !== previousRunId && row.dispatchEnqueueFailedAt === null) return row;
    }
    throw new Error(`campaign ${campaignId} was not recovered within 20 sweeps`);
  }

  // ------------------------------------------------------------------ 1
  describe('job ids', () => {
    it('1. builds a deterministic, BullMQ-valid, collision-free tick id', () => {
      const c = randomUUID();
      const r = randomUUID();
      const id = buildCampaignTickJobId(c, r, 7);
      expect(id).toBe(`campaign-tick_${c}_${r}_7`);
      expect(id).not.toContain(':');
      expect(buildCampaignTickJobId(c, r, 7)).toBe(id);
      // Case-canonical: one UUID can never yield two ids.
      expect(buildCampaignTickJobId(c.toUpperCase(), r.toUpperCase(), 7)).toBe(id);

      // Inputs that could make ids ambiguous or invalid are refused outright.
      expect(() => buildCampaignTickJobId('not-a-uuid', r, 0)).toThrow(/campaignId/);
      expect(() => buildCampaignTickJobId(c, `${r}:x`, 0)).toThrow(/dispatchRunId/);
      expect(() => buildCampaignTickJobId(c, r, -1)).toThrow(/sequence/);
      expect(() => buildCampaignTickJobId(c, r, 1.5)).toThrow(/sequence/);
    });

    it('1b. the new tick id is accepted by the installed BullMQ, and the old format is rejected by it', async () => {
      const c = randomUUID();
      const r = randomUUID();
      const job = await campaignQueue.add('tick', { campaignId: c, dispatchRunId: r, sequence: 0 }, {
        jobId: buildCampaignTickJobId(c, r, 0),
      });
      expect(job.id).toBe(buildCampaignTickJobId(c, r, 0));
      await job.remove();

      // Regression guard on the real package: this is exactly what production used to send.
      await expect(
        campaignQueue.add('tick', { campaignId: c, dispatchRunId: r, sequence: 0 }, { jobId: `campaign-tick:${c}:${r}:0` }),
      ).rejects.toThrow(/Custom Id cannot contain :/);
    });

    it('10. every custom job id this codebase builds is accepted by BullMQ, and the validator agrees with BullMQ', async () => {
      // Repository inventory of custom BullMQ job ids (apps/api is the only producer):
      //   - campaign ticks    → buildCampaignTickJobId   (was invalid, fixed)
      //   - webhook events    → buildWebhookJobId        (valid)
      //   - maintenance sweeps → repeatable jobs, ids generated by BullMQ itself
      const eventId = randomUUID();
      expect(await app.get(WebhookQueueService).enqueue(eventId)).toBe(true);
      const webhookJob = await webhookQueue().getJob(buildWebhookJobId(eventId));
      expect(webhookJob?.data).toEqual({ webhookEventId: eventId });
      await webhookJob!.remove();

      // assertValidCustomJobId rejects everything BullMQ rejects. (It is
      // deliberately stricter on ':' — BullMQ's three-segment carve-out exists
      // only for legacy repeatable jobs.)
      const probe = new Queue('bullmq-job-id-probe', { connection: redisConnection(), prefix: queuePrefixFromEnv() });
      try {
        for (const id of ['123', 'a:b', 'a:b:c:d', `campaign-tick:${randomUUID()}:${randomUUID()}:0`, 'ok-id', 'ok_id-2']) {
          let bullmqRejects = false;
          try {
            await (await probe.add('probe', {}, { jobId: id })).remove();
          } catch {
            bullmqRejects = true;
          }
          if (bullmqRejects) expect(() => assertValidCustomJobId(id)).toThrow();
          else expect(() => assertValidCustomJobId(id)).not.toThrow();
        }
      } finally {
        await probe.obliterate({ force: true });
        await probe.close();
      }
    });
  });

  // ------------------------------------------------------------------ 2-6
  describe('enqueue', () => {
    it('2. sending a campaign puts its first tick in Redis', async () => {
      const member = await workspace(app);
      const campaignId = await readyDraft(app, member.cookie, 1);

      const res = await send(app, member.cookie, campaignId);
      expect(res.status).toBe(200);

      const row = await campaign(campaignId);
      expect(row.status).toBe('QUEUED');
      expect(row.dispatchEnqueueFailedAt).toBeNull();
      const job = await campaignQueue.getJob(buildCampaignTickJobId(campaignId, row.dispatchRunId!, 0));
      expect(job).toBeTruthy();
      expect(await job!.getState()).toBe('waiting');
      expect(job!.data).toEqual({ campaignId, dispatchRunId: row.dispatchRunId, sequence: 0 });
      await job!.remove();
    });

    it('4. enqueueing the same tick twice is idempotent — one job', async () => {
      const queueService = app.get(CampaignQueueService);
      const c = randomUUID();
      const r = randomUUID();
      await queueService.enqueueTick(c, r, 0, 60_000);
      await queueService.enqueueTick(c, r, 0, 60_000);
      const jobs = await jobsFor(c);
      expect(jobs.map((job) => job.id)).toEqual([buildCampaignTickJobId(c, r, 0)]);
      await Promise.all(jobs.map((job) => job.remove()));
    });

    it('5/6. different sequence numbers and different dispatch runs produce distinct jobs', async () => {
      const queueService = app.get(CampaignQueueService);
      const c = randomUUID();
      const r1 = randomUUID();
      const r2 = randomUUID();
      await queueService.enqueueTick(c, r1, 0, 60_000);
      await queueService.enqueueTick(c, r1, 1, 60_000);
      await queueService.enqueueTick(c, r2, 0, 60_000);
      const jobs = await jobsFor(c);
      expect(jobs.map((job) => job.id).sort()).toEqual(
        [buildCampaignTickJobId(c, r1, 0), buildCampaignTickJobId(c, r1, 1), buildCampaignTickJobId(c, r2, 0)].sort(),
      );
      await Promise.all(jobs.map((job) => job.remove()));
    });

    it('unscheduling removes the pending delayed tick (removal used to look up an id that could never exist)', async () => {
      const member = await workspace(app);
      const campaignId = await readyDraft(app, member.cookie, 1);
      await getPrisma(app).campaign.update({ where: { id: campaignId }, data: { scheduledAt: new Date(Date.now() + 60 * 60_000) } });

      expect((await send(app, member.cookie, campaignId)).status).toBe(200);
      const scheduled = await campaign(campaignId);
      expect(scheduled.status).toBe('SCHEDULED');
      const job = await campaignQueue.getJob(buildCampaignTickJobId(campaignId, scheduled.dispatchRunId!, 0));
      expect(await job!.getState()).toBe('delayed');

      const res = await request(app.getHttpServer()).post(`/campaigns/${campaignId}/unschedule`).set('Cookie', member.cookie);
      expect(res.status).toBe(200);
      expect(await jobsFor(campaignId)).toHaveLength(0);
    });
  });

  // ------------------------------------------------------------------ 3
  it('3. full path: send → tick in Redis → worker → API dispatch → recipients claimed → next tick queued → completed', async () => {
    const member = await workspace(app);
    const campaignId = await readyDraft(app, member.cookie, 2);
    const sendsBefore = fakeMeta.sends;

    expect((await send(app, member.cookie, campaignId)).status).toBe(200);
    const { dispatchRunId } = await campaign(campaignId);
    await isolateQueueTo(campaignId);
    const running = await startCampaignWorker();

    // First tick claims and sends exactly one recipient, then chains the next tick.
    await vi.waitFor(async () => expect(await countByStatus(campaignId, 'SENT')).toBe(1), WAIT);
    const nextTickId = buildCampaignTickJobId(campaignId, dispatchRunId!, 1);
    await vi.waitFor(async () => {
      const next = await campaignQueue.getJob(nextTickId);
      expect(next).toBeTruthy();
    }, WAIT);
    expect((await campaign(campaignId)).status).toBe('RUNNING');

    // The delayed successor fires, sends the rest, and completes the campaign.
    await vi.waitFor(async () => expect((await campaign(campaignId)).status).toBe('COMPLETED'), { timeout: 25_000, interval: 200 });
    expect(await countByStatus(campaignId, 'SENT')).toBe(2);
    expect(fakeMeta.sends - sendsBefore).toBe(2);
    expect(running.completed).toEqual(
      expect.arrayContaining([buildCampaignTickJobId(campaignId, dispatchRunId!, 0), nextTickId]),
    );
    expect(running.failed).toHaveLength(0);
  }, 45_000);

  // ------------------------------------------------------------------ 7-9
  it('7/8/9. Redis unavailable during send: not a silent success, the campaign stays recoverable, and recovery queues and completes it once Redis is back', async () => {
    const redisDownApp = await createTestApp({ metaClient: fakeMeta, campaignQueueRedisUrl: UNREACHABLE_REDIS_URL });
    try {
      // (7) The producer itself throws, bounded, instead of swallowing.
      const started = Date.now();
      await expect(
        redisDownApp.get(CampaignQueueService).enqueueTick(randomUUID(), randomUUID(), 0, 0),
      ).rejects.toBeInstanceOf(CampaignTickEnqueueError);
      expect(Date.now() - started).toBeLessThan(10_000);

      const member = await workspace(redisDownApp);
      const campaignId = await readyDraft(redisDownApp, member.cookie, 1);

      const res = await send(redisDownApp, member.cookie, campaignId);
      expect(res.status).toBe(503);
      expect(res.body.code).toBe('CAMPAIGN_DISPATCH_DEFERRED');
      expect(res.body.message).toMatch(/will start automatically/i);
      expect(res.body.campaign.id).toBe(campaignId);

      // (8) The user's intent is kept and the missing tick is recorded durably.
      const deferred = await campaign(campaignId);
      expect(deferred.status).toBe('QUEUED');
      expect(deferred.dispatchEnqueueFailedAt).toBeTruthy();
      expect(await countByStatus(campaignId, 'QUEUED')).toBe(1);
      expect(await jobsFor(campaignId)).toHaveLength(0);
      // Re-sending cannot duplicate it.
      expect((await send(redisDownApp, member.cookie, campaignId)).status).toBe(409);

      // A sweep while Redis is still down stops early, loudly, and loses nothing.
      const downSweep = await redisDownApp.get(CampaignRecoveryService).sweep();
      expect(downSweep.enqueueFailed).toBe(true);
      const internal = await request(redisDownApp.getHttpServer())
        .post('/internal/campaigns/sweep')
        .set('authorization', `Bearer ${process.env.INTERNAL_WORKER_SECRET}`);
      expect(internal.status).toBe(503);
      const stillDeferred = await campaign(campaignId);
      expect(stillDeferred.status).toBe('QUEUED');
      expect(stillDeferred.dispatchEnqueueFailedAt).toBeTruthy();
      expect(await jobsFor(campaignId)).toHaveLength(0);

      // (9) Redis back (an instance whose Redis works): the next sweep
      // re-enqueues it, clears the marker, and a worker completes it.
      const recovered = await sweepUntilRecovered(app.get(CampaignRecoveryService), campaignId, stillDeferred.dispatchRunId);
      expect(recovered.status).toBe('QUEUED');
      const job = await campaignQueue.getJob(buildCampaignTickJobId(campaignId, recovered.dispatchRunId!, 0));
      expect(job).toBeTruthy();

      await isolateQueueTo(campaignId);
      await startCampaignWorker();
      await vi.waitFor(async () => expect((await campaign(campaignId)).status).toBe('COMPLETED'), WAIT);
      expect(await countByStatus(campaignId, 'SENT')).toBe(1);
    } finally {
      await redisDownApp.close();
    }
  }, 60_000);

  it('a failed next-tick enqueue inside a running chain is surfaced to the worker (503) and recovered by the sweep', async () => {
    const member = await workspace(app);
    const campaignId = await readyDraft(app, member.cookie, 2);
    expect((await send(app, member.cookie, campaignId)).status).toBe(200);
    const { dispatchRunId } = await campaign(campaignId);
    for (const job of await jobsFor(campaignId)) await job.remove();

    const redisDownApp = await createTestApp({ metaClient: fakeMeta, campaignQueueRedisUrl: UNREACHABLE_REDIS_URL });
    try {
      // The tick runs (sends one recipient) but cannot queue its successor.
      const tick = await request(redisDownApp.getHttpServer())
        .post(`/internal/campaigns/${campaignId}/tick`)
        .set('authorization', `Bearer ${process.env.INTERNAL_WORKER_SECRET}`)
        .send({ dispatchRunId, sequence: 0 });
      expect(tick.status).toBe(503);

      const broken = await campaign(campaignId);
      expect(broken.status).toBe('RUNNING');
      expect(broken.dispatchEnqueueFailedAt).toBeTruthy();
      expect(await countByStatus(campaignId, 'SENT')).toBe(1);
      expect(await countByStatus(campaignId, 'QUEUED')).toBe(1);
    } finally {
      await redisDownApp.close();
    }

    // Marked campaigns do not wait out the stalled threshold.
    const recovered = await sweepUntilRecovered(app.get(CampaignRecoveryService), campaignId, dispatchRunId);
    expect(await campaignQueue.getJob(buildCampaignTickJobId(campaignId, recovered.dispatchRunId!, 0))).toBeTruthy();
    await app.get(CampaignDispatchService).processTick(campaignId, recovered.dispatchRunId!);
    expect(await countByStatus(campaignId, 'SENT')).toBe(2);
    expect((await campaign(campaignId)).status).toBe('COMPLETED');
  }, 45_000);

  it('a deferred future schedule keeps its schedule when recovered: SCHEDULED, delayed tick, marker cleared', async () => {
    const redisDownApp = await createTestApp({ metaClient: fakeMeta, campaignQueueRedisUrl: UNREACHABLE_REDIS_URL });
    let campaignId: string;
    const scheduledAt = new Date(Date.now() + 60 * 60_000);
    try {
      const member = await workspace(redisDownApp);
      campaignId = await readyDraft(redisDownApp, member.cookie, 1);
      await getPrisma(app).campaign.update({ where: { id: campaignId }, data: { scheduledAt } });
      const res = await send(redisDownApp, member.cookie, campaignId);
      expect(res.status).toBe(503);
      expect(res.body.campaign.status).toBe('SCHEDULED');
    } finally {
      await redisDownApp.close();
    }

    const before = await campaign(campaignId!);
    const recovered = await sweepUntilRecovered(app.get(CampaignRecoveryService), campaignId!, before.dispatchRunId);
    expect(recovered.status).toBe('SCHEDULED');
    const job = await campaignQueue.getJob(buildCampaignTickJobId(campaignId!, recovered.dispatchRunId!, 0));
    expect(await job!.getState()).toBe('delayed');
    // Still fires at the scheduled time, not now.
    expect(job!.opts.delay!).toBeGreaterThan(50 * 60_000);
    await job!.remove();
  }, 45_000);

  it('a SCHEDULED campaign whose delayed tick never existed is recovered once its time has passed', async () => {
    const member = await workspace(app);
    const campaignId = await readyDraft(app, member.cookie, 1);
    await getPrisma(app).campaign.update({ where: { id: campaignId }, data: { scheduledAt: new Date(Date.now() + 60 * 60_000) } });
    expect((await send(app, member.cookie, campaignId)).status).toBe(200);

    // Exactly the pre-fix production state: SCHEDULED, no job, time long past.
    for (const job of await jobsFor(campaignId)) await job.remove();
    const lost = await getPrisma(app).campaign.update({
      where: { id: campaignId },
      data: { scheduledAt: new Date(Date.now() - 30 * 60_000) },
    });

    const recovery = app.get(CampaignRecoveryService);
    const recovered = await sweepUntilRecovered(recovery, campaignId, lost.dispatchRunId);
    const job = await campaignQueue.getJob(buildCampaignTickJobId(campaignId, recovered.dispatchRunId!, 0));
    expect(await job!.getState()).toBe('waiting');

    // It is not re-recovered on every pass while that tick waits to run.
    await recovery.sweep();
    expect((await campaign(campaignId)).dispatchRunId).toBe(recovered.dispatchRunId);

    await app.get(CampaignDispatchService).processTick(campaignId, recovered.dispatchRunId!);
    expect((await campaign(campaignId)).status).toBe('COMPLETED');
  }, 45_000);

  it('shares its queue name with apps/worker exactly', () => {
    expect(WORKER_CAMPAIGN_QUEUE_NAME).toBe(CAMPAIGN_QUEUE_NAME);
  });
});
