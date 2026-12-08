import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { INestApplication } from '@nestjs/common';
import type { MembershipRole } from '@cloudvision/shared';
import { createTestApp, getPrisma, grantPlan, loginAndGetCookie, seedOrgWithUser, selectWorkspace } from './helpers';
import { safeFailureSummary } from '../src/analytics/analytics.service';

/**
 * Analytics & reporting: every formula is checked against hand-built rows,
 * linked exactly the way the real send paths link them, so a passing test
 * proves the definitions — not just that an endpoint answers.
 *
 * All data is written with fixed timestamps on one past UTC day (DAY) and
 * read back with a custom range, so the assertions never depend on when the
 * suite runs.
 */
describe('Analytics', () => {
  let app: INestApplication;

  beforeAll(async () => {
    app = await createTestApp();
  });

  afterAll(async () => {
    await app.close();
  });

  const prisma = () => getPrisma(app);
  const http = () => request(app.getHttpServer());

  const isoDay = (daysAgo: number) => {
    const d = new Date();
    d.setUTCHours(0, 0, 0, 0);
    d.setUTCDate(d.getUTCDate() - daysAgo);
    return d.toISOString().slice(0, 10);
  };
  const DAY = isoDay(10);
  const PREVIOUS_DAY = isoDay(11);
  const at = (day: string, hhmm: string) => new Date(`${day}T${hhmm}:00.000Z`);
  const oneDay = (day = DAY) => ({ range: 'custom', from: day, to: day });

  interface Workspace {
    userId: string;
    organizationId: string;
    companyId: string;
    cookie: string;
    connectionId: string;
    scope: { organizationId: string; companyId: string };
  }

  async function workspace(role: MembershipRole = 'COMPANY_ADMIN'): Promise<Workspace> {
    const member = await seedOrgWithUser(prisma(), role);
    await grantPlan(prisma(), member, { monthlyOutboundMessageLimit: 1000 });
    const cookie = await loginAndGetCookie(app, member.email);
    await selectWorkspace(app, cookie, member.organizationId, member.companyId);
    const scope = { organizationId: member.organizationId, companyId: member.companyId };
    const connection = await prisma().whatsAppConnection.create({
      data: { ...scope, connectionMethod: 'MANUAL', phoneNumberId: `pn-${randomUUID()}` },
    });
    return { ...member, cookie, connectionId: connection.id, scope };
  }

  async function teammate(ws: Workspace, role: MembershipRole = 'AGENT'): Promise<{ userId: string; cookie: string }> {
    const other = await seedOrgWithUser(prisma(), role);
    const orgMembership = await prisma().organizationMembership.create({
      data: { organizationId: ws.organizationId, userId: other.userId, role, status: 'ACTIVE' },
    });
    await prisma().companyMembership.create({
      data: { ...ws.scope, organizationMembershipId: orgMembership.id, userId: other.userId, role, status: 'ACTIVE' },
    });
    const cookie = await loginAndGetCookie(app, other.email);
    await selectWorkspace(app, cookie, ws.organizationId, ws.companyId);
    return { userId: other.userId, cookie };
  }

  async function conversation(ws: Workspace, createdAt = at(DAY, '00:05')) {
    const contact = await prisma().contact.create({
      data: { ...ws.scope, waId: `1555${randomUUID().replace(/\D/g, '').slice(0, 9)}`, createdAt },
    });
    const convo = await prisma().conversation.create({
      data: { ...ws.scope, connectionId: ws.connectionId, contactId: contact.id, createdAt },
    });
    return { contactId: contact.id, conversationId: convo.id };
  }

  type Convo = Awaited<ReturnType<typeof conversation>>;

  function inbound(ws: Workspace, c: Convo, createdAt: Date) {
    return prisma().message.create({
      data: { ...ws.scope, ...c, direction: 'INBOUND', type: 'TEXT', status: 'RECEIVED', body: 'hi', createdAt },
    });
  }

  function outbound(
    ws: Workspace,
    c: Convo,
    createdAt: Date,
    options: {
      status?: 'PENDING' | 'SENT' | 'DELIVERED' | 'READ' | 'FAILED';
      userId?: string | null;
      type?: 'TEXT' | 'TEMPLATE';
      templateId?: string;
      metaMessageId?: string | null;
      clientRequestId?: string;
      readAtWithoutStatus?: boolean;
    } = {},
  ) {
    const status = options.status ?? 'READ';
    return prisma().message.create({
      data: {
        ...ws.scope,
        ...c,
        direction: 'OUTBOUND',
        type: options.type ?? 'TEXT',
        status,
        templateId: options.templateId,
        createdByUserId: options.userId ?? null,
        metaMessageId: options.metaMessageId === undefined ? (status === 'FAILED' ? null : `wamid.${randomUUID()}`) : options.metaMessageId,
        clientRequestId: options.clientRequestId ?? randomUUID(),
        body: 'reply',
        createdAt,
        deliveredAt: status === 'DELIVERED' || status === 'READ' ? createdAt : null,
        readAt: status === 'READ' || options.readAtWithoutStatus ? createdAt : null,
      },
    });
  }

  async function aiAgent(ws: Workspace) {
    return prisma().aiAgent.create({ data: { ...ws.scope, name: 'Helper', status: 'ACTIVE' } });
  }

  async function publishedAutomation(ws: Workspace, name = 'Welcome') {
    const automation = await prisma().automation.create({
      data: { ...ws.scope, name, status: 'ACTIVE', draftGraph: { nodes: [], edges: [] } },
    });
    const version = await prisma().automationVersion.create({
      data: { ...ws.scope, automationId: automation.id, version: 1, graphDefinition: { nodes: [], edges: [] } },
    });
    await prisma().automation.update({ where: { id: automation.id }, data: { publishedVersionId: version.id } });
    return { automationId: automation.id, versionId: version.id };
  }

  async function template(ws: Workspace, name = 'order_update') {
    return prisma().whatsAppTemplate.create({
      data: { ...ws.scope, connectionId: ws.connectionId, name, language: 'en_US', status: 'APPROVED', components: [], lastSyncedAt: new Date() },
    });
  }

  const get = (ws: { cookie: string }, path: string, query: Record<string, unknown> = oneDay()) =>
    http().get(`/analytics/${path}`).query(query).set('Cookie', ws.cookie);

  // --- messages -----------------------------------------------------------------

  it('11-16, 1-3. counts inbound/outbound/sent/delivered/read/failed and applies the documented denominators', async () => {
    const ws = await workspace();
    const c = await conversation(ws);
    await inbound(ws, c, at(DAY, '09:00'));
    await inbound(ws, c, at(DAY, '09:01'));
    await outbound(ws, c, at(DAY, '09:02'), { status: 'READ' });
    await outbound(ws, c, at(DAY, '09:03'), { status: 'READ' });
    await outbound(ws, c, at(DAY, '09:04'), { status: 'DELIVERED' });
    await outbound(ws, c, at(DAY, '09:05'), { status: 'SENT' });
    await outbound(ws, c, at(DAY, '09:06'), { status: 'FAILED' });
    await outbound(ws, c, at(DAY, '09:07'), { status: 'PENDING', metaMessageId: null });
    // Read receipt arrived though the delivery callback never did: still delivered.
    await outbound(ws, c, at(DAY, '09:08'), { status: 'SENT', readAtWithoutStatus: true });

    const res = await get(ws, 'messages');
    expect(res.status).toBe(200);
    expect(res.body.totals).toEqual({
      inbound: 2,
      outbound: 7,
      pending: 1,
      sent: 5,
      attempted: 6,
      delivered: 4,
      read: 3,
      failed: 1,
    });
    // delivery = delivered / attempted; read = read / delivered; failure = failed / attempted.
    expect(res.body.rates.deliveryRate).toBeCloseTo(4 / 6);
    expect(res.body.rates.readRate).toBeCloseTo(3 / 4);
    expect(res.body.rates.failureRate).toBeCloseTo(1 / 6);
  });

  it('10, 28. an empty workspace answers zeros and null rates — never NaN', async () => {
    const ws = await workspace();
    for (const path of ['overview', 'messages', 'inbox', 'ai', 'automations', 'campaigns', 'audience']) {
      const res = await get(ws, path);
      expect(res.status).toBe(200);
      expect(JSON.stringify(res.body)).not.toMatch(/NaN|Infinity/);
    }
    const messages = await get(ws, 'messages');
    expect(messages.body.rates).toEqual({ deliveryRate: null, readRate: null, failureRate: null });
    const overview = await get(ws, 'overview');
    expect(overview.body.kpis.avgFirstResponseMs).toEqual({ value: null, previous: null, change: null });
    expect(overview.body.kpis.inbound.change).toBeNull();
  });

  it('7, 17. respects the date range and groups the trend by day with zero-filled gaps', async () => {
    const ws = await workspace();
    const c = await conversation(ws, at(PREVIOUS_DAY, '00:01'));
    await inbound(ws, c, at(PREVIOUS_DAY, '10:00'));
    await inbound(ws, c, at(DAY, '10:00'));
    await inbound(ws, c, at(DAY, '23:59'));
    await inbound(ws, c, at(isoDay(9), '00:00'));

    const single = await get(ws, 'messages');
    expect(single.body.totals.inbound).toBe(2);

    const threeDays = await get(ws, 'messages', { range: 'custom', from: isoDay(12), to: isoDay(10) });
    expect(threeDays.body.range.bucket).toBe('day');
    expect(threeDays.body.trend.map((p: { bucket: string; inbound: number }) => [p.bucket, p.inbound])).toEqual([
      [isoDay(12), 0],
      [PREVIOUS_DAY, 1],
      [DAY, 2],
    ]);

    const hourly = await get(ws, 'messages');
    expect(hourly.body.range.bucket).toBe('hour');
    expect(hourly.body.trend).toHaveLength(24);
    expect(hourly.body.trend.find((p: { bucket: string }) => p.bucket === `${DAY}T10:00`).inbound).toBe(1);
  });

  it('19. buckets and bounds by the workspace time zone, not UTC', async () => {
    const ws = await workspace();
    await prisma().campaignSettings.create({ data: { ...ws.scope, defaultScheduleTimezone: 'Asia/Karachi' } });
    const c = await conversation(ws, at(PREVIOUS_DAY, '00:01'));
    // 20:00 UTC on PREVIOUS_DAY is 01:00 on DAY in Karachi (UTC+5).
    await inbound(ws, c, at(PREVIOUS_DAY, '20:00'));
    // 20:00 UTC on DAY is already the next Karachi day.
    await inbound(ws, c, at(DAY, '20:00'));

    const res = await get(ws, 'messages');
    expect(res.body.range.timeZone).toBe('Asia/Karachi');
    expect(res.body.range.start).toBe(`${PREVIOUS_DAY}T19:00:00.000Z`);
    expect(res.body.totals.inbound).toBe(1);
    expect(res.body.trend.find((p: { bucket: string }) => p.bucket === `${DAY}T01:00`).inbound).toBe(1);
  });

  it('18. historical rows (no stored source) are attributed only through durable links', async () => {
    const ws = await workspace();
    const c = await conversation(ws);
    const tpl = await template(ws);
    const agent = await aiAgent(ws);
    const { automationId, versionId } = await publishedAutomation(ws);
    const trigger = await inbound(ws, c, at(DAY, '08:00'));

    await outbound(ws, c, at(DAY, '08:01'), { userId: ws.userId });
    await outbound(ws, c, at(DAY, '08:02'), { userId: ws.userId, type: 'TEMPLATE', templateId: tpl.id });

    const aiReply = await outbound(ws, c, at(DAY, '08:03'));
    await prisma().aiGeneration.create({
      data: { ...ws.scope, agentId: agent.id, inboundMessageId: trigger.id, outboundMessageId: aiReply.id, status: 'REPLIED', provider: 'OPENAI', model: 'm' },
    });

    const autoReply = await outbound(ws, c, at(DAY, '08:04'));
    await prisma().automationRun.create({
      data: {
        ...ws.scope,
        automationId,
        automationVersionId: versionId,
        status: 'COMPLETED',
        steps: { create: [{ ...ws.scope, nodeId: 'send', nodeType: 'ACTION_SEND_TEXT', status: 'COMPLETED', output: { messageId: autoReply.id } }] },
      },
    });

    const campaignMeta = `wamid.${randomUUID()}`;
    await outbound(ws, c, at(DAY, '08:05'), { type: 'TEMPLATE', templateId: tpl.id, metaMessageId: campaignMeta });
    const group = await prisma().group.create({ data: { ...ws.scope, name: 'g' } });
    const campaign = await prisma().campaign.create({
      data: { ...ws.scope, channel: 'WHATSAPP', name: 'c', groupId: group.id, status: 'COMPLETED', startedAt: at(DAY, '08:05') },
    });
    await prisma().campaignRecipient.create({
      data: { ...ws.scope, campaignId: campaign.id, contactId: c.contactId, destination: 'x', status: 'READ', metaMessageId: campaignMeta },
    });

    const apiRequestId = randomUUID();
    await outbound(ws, c, at(DAY, '08:06'), { type: 'TEMPLATE', templateId: tpl.id, clientRequestId: apiRequestId });
    await prisma().apiIdempotencyKey.create({
      data: { ...ws.scope, idempotencyKey: randomUUID(), operation: 'messages.template', requestHash: '0'.repeat(64), clientRequestId: apiRequestId },
    });

    // No user, no link: an AI handover notice or a keyless API send.
    await outbound(ws, c, at(DAY, '08:07'));
    // Body text that *looks* like a campaign must not be read as one.
    await prisma().message.create({
      data: { ...ws.scope, ...c, direction: 'OUTBOUND', type: 'TEXT', status: 'SENT', body: '[Campaign: fake] Template: x', createdAt: at(DAY, '08:08') },
    });

    const res = await get(ws, 'messages');
    const bySource = Object.fromEntries(res.body.sources.map((s: { source: string; outbound: number }) => [s.source, s.outbound]));
    expect(bySource).toEqual({
      // A teammate's template send is a human send — a template is content, not origin.
      HUMAN_INBOX: 2,
      AI_AGENT: 1,
      AUTOMATION: 1,
      CAMPAIGN: 1,
      PUBLIC_API: 1,
      // SYSTEM is only ever known from the stored column.
      SYSTEM: 0,
      OTHER: 2,
    });
    // None of these rows has a stored source: all of it was inferred.
    expect(res.body.sources.every((s: { recorded: number }) => s.recorded === 0)).toBe(true);

    const overview = await get(ws, 'overview');
    expect(overview.body.secondary).toEqual({ humanReplies: 2, aiReplies: 1, automationSends: 1, campaignSends: 1 });
  });

  it('18b. a stored Message.source wins over inference, and NULL history still falls back', async () => {
    const ws = await workspace();
    const c = await conversation(ws);
    const agent = await aiAgent(ws);
    const trigger = await inbound(ws, c, at(DAY, '08:00'));
    const withSource = (createdAt: Date, source: 'HUMAN_INBOX' | 'AI_AGENT' | 'AUTOMATION' | 'CAMPAIGN' | 'PUBLIC_API' | 'SYSTEM' | 'OTHER', userId: string | null = null) =>
      prisma().message.create({
        data: { ...ws.scope, ...c, direction: 'OUTBOUND', type: 'TEXT', status: 'READ', source, createdByUserId: userId, readAt: createdAt, deliveredAt: createdAt, createdAt },
      });

    // Stored sources with no relationship links at all are still exact.
    await withSource(at(DAY, '08:01'), 'SYSTEM');
    await withSource(at(DAY, '08:02'), 'PUBLIC_API'); // e.g. an API send without an Idempotency-Key
    await withSource(at(DAY, '08:03'), 'AUTOMATION');
    await withSource(at(DAY, '08:04'), 'HUMAN_INBOX', ws.userId);
    // A stored source beats a conflicting relationship: the AI generation link would say AI_AGENT.
    const conflicting = await withSource(at(DAY, '08:05'), 'CAMPAIGN');
    await prisma().aiGeneration.create({
      data: { ...ws.scope, agentId: agent.id, inboundMessageId: trigger.id, outboundMessageId: conflicting.id, status: 'REPLIED', provider: 'OPENAI', model: 'm' },
    });
    // A historical row (NULL source) with an AI link is still attributed by the fallback.
    const historical = await outbound(ws, c, at(DAY, '08:06'));
    await prisma().aiGeneration.create({
      data: { ...ws.scope, agentId: agent.id, outboundMessageId: historical.id, status: 'REPLIED', provider: 'OPENAI', model: 'm' },
    });
    // A historical row with nothing to prove its origin stays unattributed.
    await outbound(ws, c, at(DAY, '08:07'));

    const res = await get(ws, 'messages');
    const rows = Object.fromEntries(
      res.body.sources.map((s: { source: string; outbound: number; recorded: number }) => [s.source, [s.outbound, s.recorded]]),
    );
    expect(rows).toEqual({
      HUMAN_INBOX: [1, 1],
      AI_AGENT: [1, 0],
      AUTOMATION: [1, 1],
      CAMPAIGN: [1, 1],
      PUBLIC_API: [1, 1],
      SYSTEM: [1, 1],
      OTHER: [1, 0],
    });
    // Inbound messages carry no source and are never part of the breakdown.
    expect((await prisma().message.findUniqueOrThrow({ where: { id: trigger.id } })).source).toBeNull();
    // Attribution never changes delivery figures.
    expect(res.body.totals).toMatchObject({ outbound: 7, delivered: 7, read: 7, failed: 0 });
  });

  it('9. compares with the previous equal-length period and withholds tiny baselines', async () => {
    const ws = await workspace();
    const c = await conversation(ws, at(PREVIOUS_DAY, '00:01'));
    for (let i = 0; i < 10; i += 1) await inbound(ws, c, at(PREVIOUS_DAY, `10:${String(i).padStart(2, '0')}`));
    for (let i = 0; i < 12; i += 1) await inbound(ws, c, at(DAY, `10:${String(i).padStart(2, '0')}`));
    await outbound(ws, c, at(PREVIOUS_DAY, '11:00'));
    await outbound(ws, c, at(DAY, '11:00'));
    await outbound(ws, c, at(DAY, '11:01'));

    const res = await get(ws, 'overview');
    expect(res.body.range.previousStart).toBe(`${PREVIOUS_DAY}T00:00:00.000Z`);
    expect(res.body.kpis.inbound).toEqual({ value: 12, previous: 10, change: 0.2 });
    // 1 -> 2 outbound: reported, but not as "+100%".
    expect(res.body.kpis.outbound).toEqual({ value: 2, previous: 1, change: null });
  });

  // --- inbox ------------------------------------------------------------------

  it('4-6, 20-21, 23. human response time excludes AI, automation and campaign sends, and ignores unanswered chats', async () => {
    const ws = await workspace();

    // A: customer waits 2 min; the AI answers at +30s (no user), a human at +2min.
    const a = await conversation(ws);
    await inbound(ws, a, at(DAY, '09:00'));
    await outbound(ws, a, new Date(`${DAY}T09:00:30.000Z`)); // AI/automation/campaign: user is null
    await outbound(ws, a, at(DAY, '09:02'), { userId: ws.userId });

    // B: answered after 20 minutes, then a follow-up exchange answered in 30s.
    const b = await conversation(ws);
    await inbound(ws, b, at(DAY, '10:00'));
    await outbound(ws, b, at(DAY, '10:20'), { userId: ws.userId });
    await outbound(ws, b, at(DAY, '10:21'), { userId: ws.userId }); // nothing waiting: not a response
    await inbound(ws, b, at(DAY, '11:00'));
    await prisma().message.create({
      data: { ...ws.scope, ...b, direction: 'OUTBOUND', type: 'TEXT', status: 'READ', createdByUserId: ws.userId, createdAt: new Date(`${DAY}T11:00:30.000Z`) },
    });

    // C: unanswered — must not appear as a 0-second response.
    const c = await conversation(ws);
    await inbound(ws, c, at(DAY, '12:00'));
    await prisma().conversation.update({ where: { id: c.conversationId }, data: { lastInboundAt: at(DAY, '12:00') } });

    const res = await get(ws, 'inbox');
    expect(res.status).toBe(200);
    const s = res.body.summary;
    expect(s.firstResponses).toBe(2);
    expect(s.avgFirstResponseMs).toBe((2 * 60_000 + 20 * 60_000) / 2);
    expect(s.medianFirstResponseMs).toBe(11 * 60_000);
    expect(s.responses).toBe(3);
    expect(s.humanReplies).toBe(4);
    expect(s.conversationsHandled).toBe(2);
    expect(s.awaitingHumanReply).toBe(1);
    const dist = Object.fromEntries(res.body.distribution.map((d: { key: string; count: number }) => [d.key, d.count]));
    expect(dist).toEqual({ under_1m: 0, '1_5m': 1, '5_15m': 0, '15_60m': 1, over_60m: 0 });
  });

  it('22, 24. per-agent figures and the live Open/Pending/Resolved queue', async () => {
    const ws = await workspace();
    const agent = await teammate(ws);

    const a = await conversation(ws);
    await inbound(ws, a, at(DAY, '09:00'));
    await outbound(ws, a, at(DAY, '09:01'), { userId: agent.userId });
    await prisma().conversation.update({ where: { id: a.conversationId }, data: { assignedToUserId: agent.userId, status: 'PENDING' } });

    const b = await conversation(ws);
    await inbound(ws, b, at(DAY, '09:00'));
    await outbound(ws, b, at(DAY, '09:05'), { userId: ws.userId });
    await prisma().conversation.update({ where: { id: b.conversationId }, data: { status: 'RESOLVED', assignedToUserId: ws.userId } });
    await prisma().auditEvent.create({
      data: { ...ws.scope, actorUserId: ws.userId, action: 'conversations.status_changed', entityType: 'conversation', entityId: b.conversationId, metadata: { from: 'OPEN', to: 'RESOLVED' }, occurredAt: at(DAY, '09:10') },
    });
    const open = await conversation(ws);
    await prisma().conversation.update({ where: { id: open.conversationId }, data: { assignedToUserId: agent.userId } });

    const inbox = await get(ws, 'inbox');
    expect(inbox.body.current).toEqual({ open: 1, pending: 1, resolved: 1, closed: 0, assigned: 2, unassigned: 0 });
    expect(inbox.body.summary.resolved).toBe(1);

    const agents = await get(ws, 'inbox/agents', { ...oneDay(), pageSize: 10 });
    expect(agents.body.total).toBe(2);
    const byId = Object.fromEntries(agents.body.rows.map((row: { userId: string }) => [row.userId, row]));
    expect(byId[agent.userId]).toMatchObject({ assignedOpen: 2, humanReplies: 1, firstResponses: 1, avgFirstResponseMs: 60_000, resolved: 0 });
    expect(byId[ws.userId]).toMatchObject({ assignedOpen: 0, humanReplies: 1, avgFirstResponseMs: 300_000, resolved: 1 });

    const paged = await get(ws, 'inbox/agents', { ...oneDay(), pageSize: 1, page: 2 });
    expect(paged.body.rows).toHaveLength(1);
    expect(paged.body.total).toBe(2);
  });

  // --- AI -----------------------------------------------------------------------

  it('25-31. AI generations, outcomes, providers, tokens and latency', async () => {
    const ws = await workspace();
    const agent = await aiAgent(ws);
    const c = await conversation(ws);
    const reply = await outbound(ws, c, at(DAY, '09:00'));
    const rows = [
      { status: 'REPLIED', provider: 'OPENAI', model: 'gpt-4o-mini', promptTokens: 100, completionTokens: 20, totalTokens: 120, latencyMs: 1000, outboundMessageId: reply.id },
      { status: 'REPLIED', provider: 'OPENAI', model: 'gpt-4o-mini', promptTokens: 200, completionTokens: 30, totalTokens: null, latencyMs: 3000 },
      { status: 'HANDOVER', provider: 'ANTHROPIC', model: 'claude-sonnet-5', promptTokens: 50, completionTokens: 5, totalTokens: 55, latencyMs: 2000, handedOver: true },
      { status: 'NO_REPLY', provider: 'GEMINI', model: 'gemini-2.5-flash', promptTokens: 10, completionTokens: 1, totalTokens: 11, latencyMs: null },
      { status: 'FAILED', provider: 'GEMINI', model: 'gemini-2.5-flash', errorCode: 'ai_provider_timeout' },
      { status: 'FAILED', provider: 'OPENAI', model: 'gpt-4o-mini', errorCode: 'ai_outside_service_window' },
    ] as const;
    for (const row of rows) {
      await prisma().aiGeneration.create({
        data: { ...ws.scope, agentId: agent.id, inputPreview: 'secret question', ...row, createdAt: at(DAY, '09:00') },
      });
    }

    const res = await get(ws, 'ai');
    expect(res.body.agentConfigured).toBe(true);
    expect(res.body.totals).toMatchObject({
      generations: 6,
      replied: 2,
      handover: 1,
      noReply: 1,
      failed: 2,
      repliesSent: 1,
      providerFailures: 1,
      avgLatencyMs: 2000,
      promptTokens: 360,
      completionTokens: 56,
      // A row without total_tokens contributes prompt + completion.
      totalTokens: 120 + 230 + 55 + 11,
    });
    const providers = Object.fromEntries(res.body.providers.map((p: { provider: string; generations: number }) => [p.provider, p.generations]));
    expect(providers).toEqual({ OPENAI: 3, GEMINI: 2, ANTHROPIC: 1 });
    expect(res.body.errors).toEqual(
      expect.arrayContaining([
        { errorCode: 'ai_provider_timeout', count: 1 },
        { errorCode: 'ai_outside_service_window', count: 1 },
      ]),
    );
    expect(res.body.knowledgeHits).toBeNull();
    expect(JSON.stringify(res.body)).not.toContain('secret question');
  });

  // --- automations ----------------------------------------------------------------

  it('32-37. automation runs, completion rate, duration, per-automation rows and safe failure details', async () => {
    const ws = await workspace();
    const first = await publishedAutomation(ws, 'Welcome');
    const second = await publishedAutomation(ws, 'Pricing');
    await prisma().automation.create({ data: { ...ws.scope, name: 'Never published', status: 'DRAFT', draftGraph: {} } });
    const run = (automation: { automationId: string; versionId: string }, status: 'COMPLETED' | 'FAILED' | 'CANCELLED', seconds: number, extra: Record<string, unknown> = {}) =>
      prisma().automationRun.create({
        data: {
          ...ws.scope,
          automationId: automation.automationId,
          automationVersionId: automation.versionId,
          status,
          stepsExecuted: 2,
          startedAt: at(DAY, '09:00'),
          completedAt: new Date(at(DAY, '09:00').getTime() + seconds * 1000),
          ...extra,
        },
      });
    await run(first, 'COMPLETED', 2);
    await run(first, 'COMPLETED', 4);
    await run(first, 'CANCELLED', 1);
    const failed = await run(second, 'FAILED', 9, {
      errorCode: 'webhook_http_error',
      errorMessage: 'Webhook failed: Bearer abc.def.ghi at https://user:pass@hooks.example.com/x?token=s3cr3t',
    });
    await prisma().automationStepRun.create({
      data: { ...ws.scope, automationRunId: failed.id, nodeId: 'hook', nodeType: 'ACTION_WEBHOOK', status: 'FAILED', errorCode: 'webhook_http_error' },
    });

    const totals = await get(ws, 'automations');
    expect(totals.body.totals).toMatchObject({
      runs: 4,
      completed: 2,
      failed: 1,
      cancelled: 1,
      completionRate: 0.5,
      avgDurationMs: 3000,
      stepsExecuted: 8,
      activeAutomations: 2,
    });

    const list = await get(ws, 'automations/list');
    expect(list.body.total).toBe(2); // the DRAFT is not usage
    const byName = Object.fromEntries(list.body.rows.map((row: { name: string }) => [row.name, row]));
    expect(byName.Welcome).toMatchObject({ runs: 3, completed: 2, failed: 0, completionRate: 2 / 3 });
    expect(byName.Pricing).toMatchObject({ runs: 1, failed: 1, completionRate: 0 });

    const failures = await get(ws, 'automations/failures');
    expect(failures.body.total).toBe(1);
    const row = failures.body.rows[0];
    expect(row).toMatchObject({ automationName: 'Pricing', nodeType: 'ACTION_WEBHOOK', errorCode: 'webhook_http_error' });
    expect(row.errorSummary).not.toMatch(/abc\.def\.ghi|user:pass|s3cr3t/);
    expect(row.errorSummary).toContain('[redacted]');
  });

  it('37. the failure summary scrubber masks credentials but keeps plain text', () => {
    expect(safeFailureSummary('The webhook endpoint answered with HTTP 500.')).toBe('The webhook endpoint answered with HTTP 500.');
    expect(safeFailureSummary(`token ${'sk_' + 'live_'}0123456789abcdefghijklmnopqrstuvwxyz used`)).toBe('token [redacted] used');
    expect(safeFailureSummary(null)).toBeNull();
  });

  // --- campaigns & templates --------------------------------------------------------

  it('38-41. campaign totals, per-campaign rows and rates, and template attribution', async () => {
    const ws = await workspace();
    const tpl = await template(ws);
    const group = await prisma().group.create({ data: { ...ws.scope, name: 'audience' } });
    const launched = await prisma().campaign.create({
      data: { ...ws.scope, channel: 'WHATSAPP', name: 'Launch', groupId: group.id, templateId: tpl.id, status: 'RUNNING', startedAt: at(DAY, '08:00') },
    });
    await prisma().campaign.create({ data: { ...ws.scope, channel: 'WHATSAPP', name: 'Draft', groupId: group.id, status: 'DRAFT' } });
    const statuses = ['READ', 'READ', 'DELIVERED', 'SENT', 'FAILED', 'QUEUED'] as const;
    for (const status of statuses) {
      const c = await conversation(ws);
      const metaMessageId = status === 'FAILED' || status === 'QUEUED' ? null : `wamid.${randomUUID()}`;
      await prisma().campaignRecipient.create({
        data: {
          ...ws.scope,
          campaignId: launched.id,
          contactId: c.contactId,
          destination: 'x',
          status,
          metaMessageId,
          deliveredAt: status === 'READ' || status === 'DELIVERED' ? at(DAY, '08:01') : null,
          readAt: status === 'READ' ? at(DAY, '08:02') : null,
        },
      });
      if (metaMessageId) {
        await outbound(ws, c, at(DAY, '08:01'), { type: 'TEMPLATE', templateId: tpl.id, metaMessageId, status: status as 'READ' | 'DELIVERED' | 'SENT' });
      }
    }

    const totals = await get(ws, 'campaigns');
    expect(totals.body.totals).toEqual({ launched: 1, recipients: 6, pending: 1, sent: 4, attempted: 5, delivered: 3, read: 2, failed: 1 });
    expect(totals.body.rates.deliveryRate).toBeCloseTo(3 / 5);
    expect(totals.body.rates.readRate).toBeCloseTo(2 / 3);
    expect(totals.body.rates.failureRate).toBeCloseTo(1 / 5);

    const list = await get(ws, 'campaigns/list');
    expect(list.body.total).toBe(1);
    expect(list.body.rows[0]).toMatchObject({ campaignId: launched.id, recipients: 6, sent: 4, delivered: 3, read: 2, failed: 1, pending: 1 });

    const templates = await get(ws, 'templates');
    expect(templates.body.rows).toEqual([
      expect.objectContaining({ templateId: tpl.id, name: 'order_update', sends: 4, delivered: 3, read: 2, failed: 0 }),
    ]);
  });

  // --- audience -------------------------------------------------------------------

  it('audience: totals, new and active contacts, growth and top tags', async () => {
    const ws = await workspace();
    const old = await conversation(ws, at(isoDay(40), '09:00'));
    const fresh = await conversation(ws, at(DAY, '09:00'));
    await inbound(ws, old, at(DAY, '10:00'));
    await outbound(ws, fresh, at(DAY, '10:00'));
    const tag = await prisma().contactTag.create({ data: { ...ws.scope, name: 'VIP-test' } });
    await prisma().contactTagAssignment.create({ data: { ...ws.scope, contactId: old.contactId, tagId: tag.id } });

    const res = await get(ws, 'audience');
    expect(res.body.totals).toEqual({ contacts: 2, newContacts: 1, active: 2, withInbound: 1, withOutbound: 1 });
    expect(res.body.topTags).toEqual([{ tagId: tag.id, name: 'VIP-test', color: 'neutral', contacts: 1 }]);
    expect(JSON.stringify(res.body)).not.toMatch(/1555\d{9}/); // no phone numbers in aggregates
  });

  // --- quota --------------------------------------------------------------------

  it('43-48. quota reuses the reservation ledger and allowance, and creates no second counter', async () => {
    const ws = await workspace();
    const periodStart = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1));
    await prisma().outboundMessageUsagePeriod.create({ data: { ...ws.scope, periodStart, reservedCount: 250 } });
    await prisma().outboundQuotaAllowance.create({
      data: { ...ws.scope, additionalMessages: 500, reason: 'test', grantedByUserId: ws.userId, periodStart },
    });
    const ledgerRowsBefore = await prisma().outboundMessageUsagePeriod.count({ where: ws.scope });

    const res = await get(ws, 'quota', {});
    expect(res.status).toBe(200);
    expect(res.body.usage).toMatchObject({ planLimit: 1000, additionalAllowance: 500, limit: 1500, used: 250, remaining: 1250 });
    expect(res.body.percentUsed).toBeCloseTo(250 / 1500);
    const nextMonth = new Date(Date.UTC(periodStart.getUTCFullYear(), periodStart.getUTCMonth() + 1, 1));
    expect(res.body.usage.resetAt).toBe(nextMonth.toISOString());
    expect(res.body.periodStart).toBe(periodStart.toISOString());

    expect(await prisma().outboundMessageUsagePeriod.count({ where: ws.scope })).toBe(ledgerRowsBefore);
    const ledger = await prisma().outboundMessageUsagePeriod.findFirstOrThrow({ where: ws.scope });
    expect(ledger.reservedCount).toBe(250);
  });

  // --- tenant isolation -------------------------------------------------------------

  it('8, 26, 42, 49. a workspace never sees another workspace’s rows, through any endpoint', async () => {
    const a = await workspace();
    const b = await workspace();
    const bc = await conversation(b);
    await inbound(b, bc, at(DAY, '09:00'));
    await outbound(b, bc, at(DAY, '09:01'), { userId: b.userId });
    const group = await prisma().group.create({ data: { ...b.scope, name: 'g' } });
    await prisma().campaign.create({
      data: { ...b.scope, channel: 'WHATSAPP', name: 'B only', groupId: group.id, status: 'COMPLETED', startedAt: at(DAY, '08:00') },
    });
    const bAutomation = await publishedAutomation(b, 'B automation');
    await prisma().automationRun.create({
      data: { ...b.scope, automationId: bAutomation.automationId, automationVersionId: bAutomation.versionId, status: 'FAILED', startedAt: at(DAY, '08:00') },
    });

    for (const path of ['messages', 'inbox', 'campaigns', 'campaigns/list', 'automations', 'automations/list', 'automations/failures', 'audience', 'templates']) {
      const res = await get(a, path, { ...oneDay(), organizationId: b.organizationId, companyId: b.companyId });
      expect(res.status).toBe(200);
      const text = JSON.stringify(res.body);
      expect(text).not.toContain('B only');
      expect(text).not.toContain('B automation');
    }
    expect((await get(a, 'messages')).body.totals.inbound).toBe(0);
    const agents = await get(a, 'inbox/agents');
    expect(agents.body.rows.map((row: { userId: string }) => row.userId)).toEqual([a.userId]);

    const csv = await get(a, 'export/campaigns', { ...oneDay(), companyId: b.companyId });
    expect(csv.status).toBe(200);
    expect(csv.text).not.toContain('B only');
  });

  // --- validation, permissions and export -----------------------------------------------

  it('27. rejects invalid, inverted and oversized ranges', async () => {
    const ws = await workspace();
    expect((await get(ws, 'messages', { range: 'custom', from: '2026-02-30', to: '2026-03-01' })).status).toBe(400);
    expect((await get(ws, 'messages', { range: 'custom', from: DAY, to: PREVIOUS_DAY })).status).toBe(400);
    expect((await get(ws, 'messages', { range: 'custom', from: isoDay(800), to: DAY })).status).toBe(400);
    expect((await get(ws, 'messages', { range: 'forever' })).status).toBe(400);
    expect((await get(ws, 'inbox/agents', { ...oneDay(), pageSize: 5000 })).status).toBe(400);
    const res = await get(ws, 'messages', { range: 'custom', from: DAY });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).not.toMatch(/select|prisma|stack/i);
  });

  it('53. agents may view analytics but not export; viewers see neither', async () => {
    const ws = await workspace();
    const agent = await teammate(ws, 'AGENT');
    const viewer = await teammate(ws, 'VIEWER');
    expect((await get(agent, 'overview')).status).toBe(200);
    expect((await get(agent, 'export/messages')).status).toBe(403);
    expect((await get(viewer, 'overview')).status).toBe(403);
    expect((await get(viewer, 'export/messages')).status).toBe(403);
    expect((await http().get('/analytics/overview')).status).toBe(401);
  });

  it('49-52. CSV exports are scoped to the range, escape formulas and carry no secrets', async () => {
    const ws = await workspace();
    const agent = await aiAgent(ws);
    await prisma().aiProviderConfig.create({
      data: { ...ws.scope, provider: 'OPENAI', model: 'gpt-4o-mini', encryptedApiKey: 'ENCRYPTED-KEY-MATERIAL', apiKeyMaskedHint: '••••abcd', status: 'CONNECTED' },
    });
    await prisma().aiGeneration.create({
      data: { ...ws.scope, agentId: agent.id, status: 'REPLIED', provider: 'OPENAI', model: 'gpt-4o-mini', inputPreview: 'PRIVATE PROMPT TEXT', createdAt: at(DAY, '09:00') },
    });
    const group = await prisma().group.create({ data: { ...ws.scope, name: 'g' } });
    await prisma().campaign.create({
      data: { ...ws.scope, channel: 'WHATSAPP', name: '=HYPERLINK("http://evil.example","x")', groupId: group.id, status: 'COMPLETED', startedAt: at(DAY, '08:00') },
    });
    await prisma().campaign.create({
      data: { ...ws.scope, channel: 'WHATSAPP', name: 'Outside the range', groupId: group.id, status: 'COMPLETED', startedAt: at(PREVIOUS_DAY, '08:00') },
    });

    const campaigns = await get(ws, 'export/campaigns');
    expect(campaigns.status).toBe(200);
    expect(campaigns.headers['content-type']).toContain('text/csv');
    expect(campaigns.headers['content-disposition']).toContain(`cloudvision-campaigns-${DAY}-to-${DAY}.csv`);
    expect(campaigns.text).toContain(`"'=HYPERLINK(""http://evil.example"",""x"")"`);
    expect(campaigns.text).not.toContain('Outside the range');

    const ai = await get(ws, 'export/ai');
    expect(ai.status).toBe(200);
    expect(ai.text).toContain('OPENAI,gpt-4o-mini,1');
    expect(ai.text).not.toMatch(/ENCRYPTED-KEY-MATERIAL|abcd|PRIVATE PROMPT TEXT/);

    for (const report of ['messages', 'agents', 'automations']) {
      const res = await get(ws, `export/${report}`);
      expect(res.status).toBe(200);
      expect(res.text.split('\r\n')[0]!.length).toBeGreaterThan(0);
    }
    expect((await get(ws, 'export/everything')).status).toBe(404);
  });
});
