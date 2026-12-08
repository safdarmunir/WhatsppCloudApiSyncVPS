import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { INestApplication } from '@nestjs/common';
import type {
  ExchangedToken,
  MediaFile,
  MetaGraphClient,
  PhoneNumberDetails,
  RemoteTemplate,
  SendMessageResult,
  TemplateMessagePayload,
  UploadedMedia,
} from '../src/whatsapp/meta-graph-client';
import { MetaApiError } from '../src/whatsapp/meta-graph-client';
import { CampaignDispatchService, MAX_SEND_ATTEMPTS } from '../src/campaigns/campaign-dispatch.service';
import { CampaignRecoveryService } from '../src/campaigns/campaign-recovery.service';
import { createTestApp, getPrisma, loginAndGetCookie, seedOrgWithUser, selectWorkspace } from './helpers';

/** Phone numbers the fixtures below legitimately own — manual setup verifies with Meta (Phase 1). */
const ownedPhoneNumberIds: string[] = [];

/**
 * Meta double with a controllable send outcome and a latch, so a send can be
 * held open while a second dispatcher runs — that is what makes the
 * concurrency assertions real rather than sequential.
 */
class FakeMetaGraphClient implements MetaGraphClient {
  public templates: RemoteTemplate[] = [];
  public sendCalls: Array<{ to: string }> = [];
  public failWith: MetaApiError | Error | null = null;
  /** When set, every send waits on this before resolving. */
  public gate: Promise<void> | null = null;
  public releaseGate: (() => void) | null = null;

  public armGate(): void {
    this.gate = new Promise<void>((resolve) => {
      this.releaseGate = resolve;
    });
  }

  public async sendTemplateMessage(
    _phoneNumberId: string,
    _accessToken: string,
    payload: TemplateMessagePayload,
  ): Promise<SendMessageResult> {
    this.sendCalls.push({ to: payload.to });
    if (this.gate) await this.gate;
    if (this.failWith) throw this.failWith;
    return { metaMessageId: `wamid.${randomUUID()}` };
  }

  public async getPhoneNumberDetails(phoneNumberId: string): Promise<PhoneNumberDetails> {
    return { id: phoneNumberId };
  }
  public async listPhoneNumbers(): Promise<PhoneNumberDetails[]> {
    return ownedPhoneNumberIds.map((id) => ({ id }));
  }
  public async listTemplates(): Promise<RemoteTemplate[]> {
    return this.templates;
  }
  public async exchangeCodeForToken(): Promise<ExchangedToken> {
    return { accessToken: 'unused' };
  }
  public async subscribeAppToWaba(): Promise<void> {}
  public async registerPhoneNumber(): Promise<void> {}
  public async sendTextMessage(): Promise<SendMessageResult> {
    return { metaMessageId: `wamid.${randomUUID()}` };
  }
  public async sendImageMessage(): Promise<SendMessageResult> {
    return { metaMessageId: `wamid.${randomUUID()}` };
  }
  public async sendAudioMessage(): Promise<SendMessageResult> {
    return { metaMessageId: `wamid.${randomUUID()}` };
  }
  public async uploadMedia(): Promise<UploadedMedia> {
    return { mediaId: 'unused' };
  }
  public async getMedia(): Promise<MediaFile> {
    return { data: Buffer.from(''), mimeType: 'image/jpeg' };
  }
  public async createTemplate() {
    return { id: 'unused' };
  }
  public async getTemplate(): Promise<RemoteTemplate> {
    return { id: 'unused', name: 'unused', language: 'en_US', components: [] };
  }
  public async deleteTemplate(): Promise<void> {}
}

describe('Campaigns: concurrency, claims and recovery (Phase 2)', () => {
  let app: INestApplication;
  let fakeMeta: FakeMetaGraphClient;

  beforeAll(async () => {
    fakeMeta = new FakeMetaGraphClient();
    app = await createTestApp({ metaClient: fakeMeta });
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    fakeMeta.sendCalls = [];
    fakeMeta.failWith = null;
    fakeMeta.gate = null;
    fakeMeta.releaseGate = null;
  });

  function dispatch() {
    return app.get(CampaignDispatchService);
  }

  async function admin() {
    const prisma = getPrisma(app);
    const member = await seedOrgWithUser(prisma, 'COMPANY_ADMIN');
    const cookie = await loginAndGetCookie(app, member.email);
    await selectWorkspace(app, cookie, member.organizationId, member.companyId);

    const digits = randomUUID().replace(/\D/g, '').padEnd(15, '8').slice(0, 15);
    ownedPhoneNumberIds.push(digits);
    const res = await request(app.getHttpServer())
      .post('/whatsapp/connection/manual')
      .set('Cookie', cookie)
      .send({
        phoneNumberId: digits,
        wabaId: `waba${digits}`.slice(0, 15),
        accessToken: 'EAAG' + 'x'.repeat(40),
        webhookVerifyToken: 'a-verify-token-value',
      });
    if (res.status !== 200) throw new Error(`connect failed: ${res.status} ${JSON.stringify(res.body)}`);
    return { ...member, cookie };
  }

  async function approvedTemplate(cookie: string) {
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
    const res = await request(app.getHttpServer()).post('/templates/sync').set('Cookie', cookie);
    if (res.status !== 200) throw new Error(`sync failed: ${res.status}`);
    return res.body.templates[0] as { id: string };
  }

  /** Same PK-format generator the other campaign suites use — normalizePhone accepts it. */
  function uniquePhone(): string {
    return `923${randomUUID().replace(/\D/g, '').padEnd(9, '4').slice(0, 9)}`;
  }

  async function groupWith(cookie: string, count: number) {
    const rows = Array.from({ length: count }, (_, index) => ({
      name: `Person ${index}`,
      phone: uniquePhone(),
    }));
    const res = await request(app.getHttpServer())
      .post('/contacts/import')
      .set('Cookie', cookie)
      .send({ rows, group: { mode: 'new', name: `Group ${randomUUID()}` }, dryRun: false });
    if (res.status !== 200) {
      throw new Error(`Failed to seed group: ${res.status} ${JSON.stringify(res.body)}`);
    }
    if (res.body.result.summary?.imported !== undefined && res.body.result.summary.imported < count) {
      throw new Error(`Only imported ${res.body.result.summary.imported}/${count}: ${JSON.stringify(res.body.result)}`);
    }
    return res.body.result.groupId as string;
  }

  /** Creates a campaign already dispatched to QUEUED with materialized recipients. */
  async function sentCampaign(cookie: string, recipients: number, ratePerMinute = 600) {
    const template = await approvedTemplate(cookie);
    const groupId = await groupWith(cookie, recipients);
    const draft = await request(app.getHttpServer())
      .post('/campaigns/whatsapp')
      .set('Cookie', cookie)
      .send({ name: `Campaign ${randomUUID()}`, groupId });
    const campaignId = draft.body.campaign.id as string;
    await request(app.getHttpServer())
      .patch(`/campaigns/${campaignId}`)
      .set('Cookie', cookie)
      .send({ templateId: template.id, sendRatePerMinute: ratePerMinute });
    const sendRes = await request(app.getHttpServer()).post(`/campaigns/${campaignId}/send`).set('Cookie', cookie);
    if (sendRes.status !== 200) throw new Error(`send failed: ${sendRes.status} ${JSON.stringify(sendRes.body)}`);
    if (sendRes.body.campaign.eligibleRecipients !== recipients) {
      throw new Error(
        `fixture expected ${recipients} recipients, got ${sendRes.body.campaign.eligibleRecipients}`,
      );
    }
    return campaignId;
  }

  function countByStatus(campaignId: string, status: string) {
    return getPrisma(app).campaignRecipient.count({ where: { campaignId, status: status as never } });
  }

  // ---------------------------------------------------------------- A
  it('A. two dispatchers running at once never send the same recipient twice', async () => {
    const member = await admin();
    const campaignId = await sentCampaign(member.cookie, 6);

    // Both ticks race the same QUEUED set. FOR UPDATE SKIP LOCKED must give
    // each a disjoint slice.
    await Promise.all([dispatch().processTick(campaignId), dispatch().processTick(campaignId)]);

    const recipients = await getPrisma(app).campaignRecipient.findMany({ where: { campaignId } });
    expect(recipients).toHaveLength(6);
    expect(recipients.every((row) => row.status === 'SENT')).toBe(true);

    // The decisive assertion: exactly one Meta send per recipient.
    const destinations = fakeMeta.sendCalls.map((call) => call.to);
    expect(destinations).toHaveLength(6);
    expect(new Set(destinations).size).toBe(6);
  });

  it('A2. a recipient already SENT is never re-claimed by a later tick', async () => {
    const member = await admin();
    const campaignId = await sentCampaign(member.cookie, 3);

    await dispatch().processTick(campaignId);
    expect(fakeMeta.sendCalls).toHaveLength(3);

    // A stale/duplicate tick arriving afterwards must find nothing to do.
    await dispatch().processTick(campaignId);
    expect(fakeMeta.sendCalls).toHaveLength(3);
  });

  // ---------------------------------------------------------------- B
  it('B. pause while a tick is in flight, then resume, produces no duplicate send', async () => {
    const member = await admin();
    const campaignId = await sentCampaign(member.cookie, 4);
    const prisma = getPrisma(app);

    // Hold the first send open, pause mid-flight, then let it finish.
    fakeMeta.armGate();
    const inFlight = dispatch().processTick(campaignId);
    await new Promise((resolve) => setTimeout(resolve, 150));
    await request(app.getHttpServer()).post(`/campaigns/${campaignId}/pause`).set('Cookie', member.cookie);
    fakeMeta.releaseGate?.();
    await inFlight;

    const afterPause = await prisma.campaign.findUnique({ where: { id: campaignId } });
    expect(afterPause?.status).toBe('PAUSED');
    // Pause retires the generation, so the in-flight chain cannot reschedule.
    expect(afterPause?.dispatchRunId).toBeNull();
    const sendsDuringPause = fakeMeta.sendCalls.length;

    await request(app.getHttpServer()).post(`/campaigns/${campaignId}/resume`).set('Cookie', member.cookie);
    const resumed = await prisma.campaign.findUnique({ where: { id: campaignId } });
    expect(resumed?.dispatchRunId).toBeTruthy();

    // The superseded chain's next tick is a no-op; only the resumed chain works.
    await dispatch().processTick(campaignId, afterPause?.dispatchRunId ?? undefined);
    expect(fakeMeta.sendCalls).toHaveLength(sendsDuringPause);

    await dispatch().processTick(campaignId, resumed!.dispatchRunId!);
    const destinations = fakeMeta.sendCalls.map((call) => call.to);
    expect(new Set(destinations).size).toBe(destinations.length);
    expect(await countByStatus(campaignId, 'SENT')).toBe(4);
  });

  // ---------------------------------------------------------------- C
  it('C. unschedule then reschedule leaves the old chain unable to send', async () => {
    const member = await admin();
    const template = await approvedTemplate(member.cookie);
    const groupId = await groupWith(member.cookie, 2);
    const draft = await request(app.getHttpServer())
      .post('/campaigns/whatsapp')
      .set('Cookie', member.cookie)
      .send({ name: 'Scheduled', groupId });
    const campaignId = draft.body.campaign.id as string;
    await request(app.getHttpServer())
      .patch(`/campaigns/${campaignId}`)
      .set('Cookie', member.cookie)
      .send({ templateId: template.id, scheduledAt: new Date(Date.now() + 3_600_000).toISOString() });
    await request(app.getHttpServer()).post(`/campaigns/${campaignId}/send`).set('Cookie', member.cookie);

    const prisma = getPrisma(app);
    const scheduled = await prisma.campaign.findUnique({ where: { id: campaignId } });
    const staleRunId = scheduled!.dispatchRunId!;
    expect(staleRunId).toBeTruthy();

    await request(app.getHttpServer()).post(`/campaigns/${campaignId}/unschedule`).set('Cookie', member.cookie);
    await request(app.getHttpServer())
      .patch(`/campaigns/${campaignId}`)
      .set('Cookie', member.cookie)
      .send({ scheduledAt: null });
    await request(app.getHttpServer()).post(`/campaigns/${campaignId}/send`).set('Cookie', member.cookie);

    const rescheduled = await prisma.campaign.findUnique({ where: { id: campaignId } });
    expect(rescheduled!.dispatchRunId).not.toBe(staleRunId);

    // The old delayed job firing late must not send anything.
    await dispatch().processTick(campaignId, staleRunId);
    expect(fakeMeta.sendCalls).toHaveLength(0);

    await dispatch().processTick(campaignId, rescheduled!.dispatchRunId!);
    expect(fakeMeta.sendCalls).toHaveLength(2);
    expect(await countByStatus(campaignId, 'SENT')).toBe(2);
  });

  // ---------------------------------------------------------------- D
  it('D. retryFailed while RUNNING replaces the chain rather than adding a second one', async () => {
    const member = await admin();
    const campaignId = await sentCampaign(member.cookie, 2);
    const prisma = getPrisma(app);

    fakeMeta.failWith = new MetaApiError('Invalid recipient.', 400);
    await dispatch().processTick(campaignId);
    expect(await countByStatus(campaignId, 'FAILED')).toBe(2);

    // Draining the batch completed the campaign and cleared its generation.
    // Put it back into a "chain still running" shape with a concrete stale
    // generation, so the assertion below actually exercises the fence rather
    // than passing `undefined` (which legitimately means "adopt current").
    const staleRunId = randomUUID();
    await prisma.campaign.update({
      where: { id: campaignId },
      data: { status: 'RUNNING', completedAt: null, dispatchRunId: staleRunId },
    });
    const before = await prisma.campaign.findUnique({ where: { id: campaignId } });
    expect(before!.dispatchRunId).toBe(staleRunId);

    fakeMeta.failWith = null;
    const retryRes = await request(app.getHttpServer())
      .post(`/campaigns/${campaignId}/retry-failed`)
      .set('Cookie', member.cookie);
    expect(retryRes.status).toBe(200);

    const after = await prisma.campaign.findUnique({ where: { id: campaignId } });
    // A brand-new generation retires the chain that was running.
    expect(after!.dispatchRunId).not.toBe(before!.dispatchRunId);
    // Retry also resets the attempt budget, or the claim query would skip them.
    const recipients = await prisma.campaignRecipient.findMany({ where: { campaignId } });
    expect(recipients.every((row) => row.attemptCount === 0)).toBe(true);

    const sendsBefore = fakeMeta.sendCalls.length;
    await dispatch().processTick(campaignId, staleRunId);
    expect(fakeMeta.sendCalls).toHaveLength(sendsBefore);

    await dispatch().processTick(campaignId, after!.dispatchRunId!);
    expect(await countByStatus(campaignId, 'SENT')).toBe(2);
  });

  // ---------------------------------------------------------------- E / J
  it('E. a claim abandoned by a crashed worker is recoverable once its lease expires', async () => {
    const member = await admin();
    const campaignId = await sentCampaign(member.cookie, 1);
    const prisma = getPrisma(app);

    // Simulate a worker that claimed the row and died before sending.
    await prisma.campaignRecipient.updateMany({
      where: { campaignId },
      data: { status: 'SENDING', claimedAt: new Date(), claimToken: randomUUID(), attemptCount: 1 },
    });

    // While the lease is live the row is untouchable — no double send.
    await dispatch().processTick(campaignId);
    expect(fakeMeta.sendCalls).toHaveLength(0);

    // Once the lease expires it becomes claimable again.
    await prisma.campaignRecipient.updateMany({
      where: { campaignId },
      data: { claimedAt: new Date(Date.now() - 10 * 60 * 1000) },
    });
    await dispatch().processTick(campaignId);
    expect(fakeMeta.sendCalls).toHaveLength(1);
    expect(await countByStatus(campaignId, 'SENT')).toBe(1);
  });

  it('J. an ambiguous crashed send is retried a bounded number of times, then failed for review', async () => {
    const member = await admin();
    const campaignId = await sentCampaign(member.cookie, 1);
    const prisma = getPrisma(app);

    // A row that has already consumed the whole attempt budget — the
    // "Meta may or may not have accepted it" case.
    await prisma.campaignRecipient.updateMany({
      where: { campaignId },
      data: {
        status: 'SENDING',
        claimedAt: new Date(Date.now() - 10 * 60 * 1000),
        claimToken: randomUUID(),
        attemptCount: MAX_SEND_ATTEMPTS,
      },
    });

    await dispatch().processTick(campaignId);
    // Never re-sent: the attempt ceiling stops an unbounded duplicate loop.
    expect(fakeMeta.sendCalls).toHaveLength(0);

    // And the sweeper does not silently drop it either.
    const row = await prisma.campaignRecipient.findFirst({ where: { campaignId } });
    expect(row?.status).toBe('SENDING');
    expect(row?.attemptCount).toBe(MAX_SEND_ATTEMPTS);
  });

  // ---------------------------------------------------------------- F/G/H/I
  it('F. a Meta timeout is treated as retryable and releases the claim', async () => {
    const member = await admin();
    const campaignId = await sentCampaign(member.cookie, 1);
    fakeMeta.failWith = new MetaApiError('Meta did not respond within 15s.', 504);

    await dispatch().processTick(campaignId);

    const row = await getPrisma(app).campaignRecipient.findFirst({ where: { campaignId } });
    expect(row?.status).toBe('QUEUED');
    expect(row?.claimToken).toBeNull();
    expect(row?.attemptCount).toBe(1);
  });

  it('G. a Meta 429 rate limit is retryable, not a permanent failure', async () => {
    const member = await admin();
    const campaignId = await sentCampaign(member.cookie, 1);
    fakeMeta.failWith = new MetaApiError('Too many requests.', 429);

    await dispatch().processTick(campaignId);

    const row = await getPrisma(app).campaignRecipient.findFirst({ where: { campaignId } });
    expect(row?.status).toBe('QUEUED');
    expect(row?.failureReason).toMatch(/too many requests/i);
  });

  it('H. a Meta 5xx / network failure is retryable', async () => {
    const member = await admin();
    const campaignId = await sentCampaign(member.cookie, 1);
    fakeMeta.failWith = new MetaApiError('Could not reach Meta.', 503);

    await dispatch().processTick(campaignId);

    expect(await countByStatus(campaignId, 'QUEUED')).toBe(1);
  });

  it('I. a permanent Meta error fails immediately and is never retried forever', async () => {
    const member = await admin();
    const campaignId = await sentCampaign(member.cookie, 1);
    fakeMeta.failWith = new MetaApiError('Invalid phone number.', 400);

    await dispatch().processTick(campaignId);
    expect(await countByStatus(campaignId, 'FAILED')).toBe(1);
    const sendsAfterFirst = fakeMeta.sendCalls.length;

    // Further ticks must not keep hammering Meta with a request that can
    // never succeed.
    await dispatch().processTick(campaignId);
    expect(fakeMeta.sendCalls).toHaveLength(sendsAfterFirst);
  });

  it('I2. a transient failure stops retrying once the attempt budget is spent', async () => {
    const member = await admin();
    const campaignId = await sentCampaign(member.cookie, 1);
    fakeMeta.failWith = new MetaApiError('Could not reach Meta.', 503);

    for (let tick = 0; tick < MAX_SEND_ATTEMPTS + 2; tick += 1) {
      await dispatch().processTick(campaignId);
    }

    expect(fakeMeta.sendCalls.length).toBeLessThanOrEqual(MAX_SEND_ATTEMPTS);
    const row = await getPrisma(app).campaignRecipient.findFirst({ where: { campaignId } });
    expect(row?.status).toBe('FAILED');
    expect(row?.failureReason).toMatch(/gave up after/i);
  });

  // ---------------------------------------------------------------- O
  it('O. a stale tick against a CANCELLED campaign sends nothing', async () => {
    const member = await admin();
    const campaignId = await sentCampaign(member.cookie, 3);
    const prisma = getPrisma(app);
    const before = await prisma.campaign.findUnique({ where: { id: campaignId } });

    await request(app.getHttpServer()).post(`/campaigns/${campaignId}/cancel`).set('Cookie', member.cookie);

    await dispatch().processTick(campaignId, before!.dispatchRunId!);
    expect(fakeMeta.sendCalls).toHaveLength(0);
    expect(await countByStatus(campaignId, 'SENT')).toBe(0);

    const after = await prisma.campaign.findUnique({ where: { id: campaignId } });
    expect(after?.status).toBe('CANCELLED');
  });

  // ---------------------------------------------------- recovery sweeper
  it('recovery sweep restarts a stalled RUNNING campaign and releases expired claims', async () => {
    const member = await admin();
    const campaignId = await sentCampaign(member.cookie, 2);
    const prisma = getPrisma(app);

    // A chain that died: RUNNING, heartbeat long past, one claim abandoned.
    await prisma.campaign.update({
      where: { id: campaignId },
      data: { status: 'RUNNING', lastTickAt: new Date(Date.now() - 30 * 60 * 1000) },
    });
    const stale = await prisma.campaign.findUnique({ where: { id: campaignId } });
    const firstRecipient = await prisma.campaignRecipient.findFirst({ where: { campaignId } });
    await prisma.campaignRecipient.update({
      where: { id: firstRecipient!.id },
      data: { status: 'SENDING', claimedAt: new Date(Date.now() - 30 * 60 * 1000), claimToken: randomUUID() },
    });

    // One sweep processes a bounded window of the oldest stalled campaigns.
    // The shared test database accumulates stalled campaigns from earlier
    // files and earlier runs, so this campaign may not be in the first
    // window — exactly as it would not be on a platform with a backlog.
    // Sweep until it is handled; each pass drains a window, so this
    // converges (and is bounded so a genuine regression still fails).
    const recovery = app.get(CampaignRecoveryService);
    let recovered = stale;
    for (let pass = 0; pass < 20; pass += 1) {
      const result = await recovery.sweep();
      recovered = await prisma.campaign.findUnique({ where: { id: campaignId } });
      if (recovered!.dispatchRunId !== stale!.dispatchRunId) {
        expect(result.recovered).toBeGreaterThanOrEqual(1);
        break;
      }
    }

    expect(recovered!.dispatchRunId).not.toBe(stale!.dispatchRunId);
    expect(await countByStatus(campaignId, 'QUEUED')).toBe(2);

    await dispatch().processTick(campaignId, recovered!.dispatchRunId!);
    expect(await countByStatus(campaignId, 'SENT')).toBe(2);
  });

  it('recovery sweep never revives a cancelled or paused campaign', async () => {
    const member = await admin();
    const prisma = getPrisma(app);
    const staleTick = new Date(Date.now() - 30 * 60 * 1000);

    const cancelledId = await sentCampaign(member.cookie, 1);
    await request(app.getHttpServer()).post(`/campaigns/${cancelledId}/cancel`).set('Cookie', member.cookie);
    await prisma.campaign.update({ where: { id: cancelledId }, data: { lastTickAt: staleTick } });

    const pausedId = await sentCampaign(member.cookie, 1);
    await request(app.getHttpServer()).post(`/campaigns/${pausedId}/pause`).set('Cookie', member.cookie);
    await prisma.campaign.update({ where: { id: pausedId }, data: { lastTickAt: staleTick } });

    await app.get(CampaignRecoveryService).sweep();

    const cancelled = await prisma.campaign.findUnique({ where: { id: cancelledId } });
    const paused = await prisma.campaign.findUnique({ where: { id: pausedId } });
    expect(cancelled?.status).toBe('CANCELLED');
    expect(cancelled?.dispatchRunId).toBeNull();
    expect(paused?.status).toBe('PAUSED');
    expect(paused?.dispatchRunId).toBeNull();
  });

  it('recovery sweep completes a campaign whose chain died after the last send', async () => {
    const member = await admin();
    const campaignId = await sentCampaign(member.cookie, 1);
    const prisma = getPrisma(app);

    await dispatch().processTick(campaignId);
    expect(await countByStatus(campaignId, 'SENT')).toBe(1);

    // Everything sent, but the chain died before recording completion.
    await prisma.campaign.update({
      where: { id: campaignId },
      data: { status: 'RUNNING', completedAt: null, lastTickAt: new Date(Date.now() - 30 * 60 * 1000) },
    });

    // Same bounded-window reasoning as the test above.
    const recovery = app.get(CampaignRecoveryService);
    let finished = await prisma.campaign.findUnique({ where: { id: campaignId } });
    for (let pass = 0; pass < 20 && finished?.status !== 'COMPLETED'; pass += 1) {
      await recovery.sweep();
      finished = await prisma.campaign.findUnique({ where: { id: campaignId } });
    }

    expect(finished?.status).toBe('COMPLETED');
    expect(finished?.dispatchRunId).toBeNull();
  });

  // ---------------------------------------------------------------- N
  it('N. the recovery sweep and claims stay tenant-scoped across workspaces', async () => {
    const tenantA = await admin();
    const tenantB = await admin();
    const campaignA = await sentCampaign(tenantA.cookie, 2);
    const campaignB = await sentCampaign(tenantB.cookie, 2);
    const prisma = getPrisma(app);

    await dispatch().processTick(campaignA);

    // Only tenant A's recipients moved.
    expect(await countByStatus(campaignA, 'SENT')).toBe(2);
    expect(await countByStatus(campaignB, 'QUEUED')).toBe(2);
    expect(await countByStatus(campaignB, 'SENT')).toBe(0);

    const bRows = await prisma.campaignRecipient.findMany({ where: { campaignId: campaignB } });
    expect(bRows.every((row) => row.organizationId === tenantB.organizationId)).toBe(true);
    expect(bRows.every((row) => row.claimToken === null)).toBe(true);
  });

  it('N2. a cross-tenant campaign action is rejected before any dispatch state changes', async () => {
    const owner = await admin();
    const attacker = await admin();
    const campaignId = await sentCampaign(owner.cookie, 1);
    const prisma = getPrisma(app);
    const before = await prisma.campaign.findUnique({ where: { id: campaignId } });

    for (const action of ['pause', 'cancel', 'retry-failed', 'resume']) {
      const res = await request(app.getHttpServer())
        .post(`/campaigns/${campaignId}/${action}`)
        .set('Cookie', attacker.cookie);
      expect(res.status).toBe(404);
    }

    const after = await prisma.campaign.findUnique({ where: { id: campaignId } });
    expect(after?.status).toBe(before?.status);
    expect(after?.dispatchRunId).toBe(before?.dispatchRunId);
  });
});
