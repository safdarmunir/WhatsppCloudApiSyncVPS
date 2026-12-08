import { Injectable } from '@nestjs/common';
import { Prisma } from '@cloudvision/database';
import {
  compared,
  deliveryRates,
  isValidTimeZone,
  MESSAGE_SOURCES,
  MIN_COMPARISON_SAMPLES,
  outboundUsagePeriodEnd,
  outboundUsagePeriodStart,
  ratio,
  resolveAnalyticsRange,
  RESPONSE_TIME_BUCKETS,
  type AgentAnalyticsRow,
  type AiAnalytics,
  type AiOutcomeRow,
  type AnalyticsPage,
  type AnalyticsRange,
  type AnalyticsRangeQuery,
  type AnalyticsTableQuery,
  type AudienceAnalytics,
  type AutomationAnalytics,
  type AutomationAnalyticsRow,
  type AutomationFailureRow,
  type CampaignAnalytics,
  type CampaignAnalyticsRow,
  type InboxAnalytics,
  type MessageAnalytics,
  type MessageSource,
  type OverviewAnalytics,
  type QuotaAnalytics,
  type TemplateAnalyticsRow,
} from '@cloudvision/shared';
import { PrismaService } from '../prisma/prisma.service';
import { OutboundMessageQuotaService } from '../entitlements/outbound-message-quota.service';
import {
  bucketLabel,
  bucketOf,
  bucketSeries,
  humanResponseEventsCte,
  inWindow,
  messageSourceCase,
  num,
  numOrNull,
  OUTBOUND_DELIVERY_COLUMNS,
  tenantWhere,
  type TenantScope,
  type Window,
} from './analytics-sql';

/** Failures the provider itself caused, as opposed to workspace setup. */
const PROVIDER_FAILURE_CODES = [
  'ai_provider_unauthorized',
  'ai_provider_rate_limited',
  'ai_provider_unavailable',
  'ai_provider_timeout',
  'ai_provider_invalid_response',
  'ai_model_not_supported',
];

interface MessageTotalsRow {
  inbound: number;
  outbound: number;
  pending: number;
  sent: number;
  delivered: number;
  read: number;
  failed: number;
}

/**
 * Stored automation errors are customer-safe by contract, but a failure
 * summary is shown to every analytics viewer and exported to CSV, so it is
 * scrubbed again here: bearer tokens, credentials embedded in URLs, and
 * long opaque token-like strings are masked, and the text is bounded.
 */
export function safeFailureSummary(message: string | null): string | null {
  if (!message) return null;
  return message
    .replace(/bearer\s+[^\s,;]+/gi, 'Bearer [redacted]')
    .replace(/(https?:\/\/)[^\s/@]+@/gi, '$1[redacted]@')
    .replace(/([?&](?:token|key|secret|signature|access_token|api_key)=)[^\s&]+/gi, '$1[redacted]')
    .replace(/\b[A-Za-z0-9_\-]{32,}\b/g, '[redacted]')
    .slice(0, 300);
}

/**
 * Read-only reporting over the rows the platform already keeps.
 *
 * Every method takes the caller's tenant scope and nothing else identifies
 * a workspace: ids in the query string (agents, campaigns, automations) are
 * never used to widen a query, only to page within it. All aggregation runs
 * in Postgres against indexed, date-bounded ranges — no raw message rows
 * are loaded into Node, and no query is issued per table row.
 */
@Injectable()
export class AnalyticsService {
  /** Zones Postgres has confirmed it understands; checked once per process. */
  private readonly postgresZones = new Map<string, boolean>();

  public constructor(
    private readonly prisma: PrismaService,
    private readonly quota: OutboundMessageQuotaService,
  ) {}

  // --- range ------------------------------------------------------------------

  /**
   * The workspace's reporting zone. CloudVision has no workspace-wide time
   * zone setting yet; the one workspace-level zone it stores is the campaign
   * scheduling default, so analytics uses it (UTC when unset) rather than
   * each viewer's browser — two teammates must see the same numbers.
   */
  public async timeZoneFor(scope: TenantScope): Promise<string> {
    const settings = await this.prisma.campaignSettings.findUnique({
      where: { organizationId_companyId: scope },
      select: { defaultScheduleTimezone: true },
    });
    const zone = settings?.defaultScheduleTimezone ?? 'UTC';
    if (!isValidTimeZone(zone)) return 'UTC';
    return (await this.postgresKnowsZone(zone)) ? zone : 'UTC';
  }

  public async range(scope: TenantScope, query: AnalyticsRangeQuery, now: Date = new Date()): Promise<AnalyticsRange> {
    return resolveAnalyticsRange(query, await this.timeZoneFor(scope), now);
  }

  private async postgresKnowsZone(zone: string): Promise<boolean> {
    const cached = this.postgresZones.get(zone);
    if (cached !== undefined) return cached;
    const rows = await this.prisma.$queryRaw<Array<{ ok: boolean }>>(
      Prisma.sql`SELECT EXISTS (SELECT 1 FROM pg_timezone_names WHERE name = ${zone}) AS ok`,
    );
    const ok = rows[0]?.ok === true;
    this.postgresZones.set(zone, ok);
    return ok;
  }

  // --- overview -----------------------------------------------------------------

  public async overview(scope: TenantScope, range: AnalyticsRange): Promise<OverviewAnalytics> {
    const current = currentWindow(range);
    const previous = previousWindow(range);
    const [now, before, contactsNow, contactsBefore, conversationsNow, conversationsBefore, responseNow, responseBefore, sources] =
      await Promise.all([
        this.messageTotals(scope, current),
        this.messageTotals(scope, previous),
        this.newContactCount(scope, current),
        this.newContactCount(scope, previous),
        this.activeConversationCount(scope, current),
        this.activeConversationCount(scope, previous),
        this.firstResponseAverage(scope, current),
        this.firstResponseAverage(scope, previous),
        this.sourceBreakdown(scope, current),
      ]);
    const bySource = (source: MessageSource) => sources.find((row) => row.source === source)?.outbound ?? 0;
    return {
      range,
      kpis: {
        inbound: compared(now.inbound, before.inbound),
        outbound: compared(now.outbound, before.outbound),
        delivered: compared(now.delivered, before.delivered),
        read: compared(now.read, before.read),
        failed: compared(now.failed, before.failed),
        newContacts: compared(contactsNow, contactsBefore),
        conversations: compared(conversationsNow, conversationsBefore),
        // Averages are compared only when both periods have enough first
        // responses; the percentage then measures time, not a count baseline.
        avgFirstResponseMs:
          responseNow.count >= MIN_COMPARISON_SAMPLES && responseBefore.count >= MIN_COMPARISON_SAMPLES
            ? compared(responseNow.avg, responseBefore.avg, 1)
            : { value: responseNow.avg, previous: responseBefore.avg, change: null },
      },
      secondary: {
        humanReplies: bySource('HUMAN_INBOX'),
        aiReplies: bySource('AI_AGENT'),
        automationSends: bySource('AUTOMATION'),
        campaignSends: bySource('CAMPAIGN'),
      },
    };
  }

  // --- messages -----------------------------------------------------------------

  public async messages(scope: TenantScope, range: AnalyticsRange): Promise<MessageAnalytics> {
    const window = currentWindow(range);
    const [totals, trend, sources] = await Promise.all([
      this.messageTotals(scope, window),
      this.messageTrend(scope, range),
      this.sourceBreakdown(scope, window),
    ]);
    const attempted = totals.sent + totals.failed;
    return {
      range,
      totals: { ...totals, attempted },
      rates: deliveryRates({ attempted, delivered: totals.delivered, read: totals.read, failed: totals.failed }),
      trend,
      sources,
    };
  }

  private async messageTotals(scope: TenantScope, window: Window): Promise<MessageTotalsRow> {
    const rows = await this.prisma.$queryRaw<MessageTotalsRow[]>(Prisma.sql`
      SELECT count(*) FILTER (WHERE m.direction = 'INBOUND')::int AS inbound,
             count(*) FILTER (WHERE m.direction = 'OUTBOUND')::int AS outbound,
             ${OUTBOUND_DELIVERY_COLUMNS}
        FROM messages m
       WHERE ${tenantWhere('m', scope)} AND ${inWindow('m.created_at', window)}`);
    const row = rows[0];
    return {
      inbound: num(row?.inbound),
      outbound: num(row?.outbound),
      pending: num(row?.pending),
      sent: num(row?.sent),
      delivered: num(row?.delivered),
      read: num(row?.read),
      failed: num(row?.failed),
    };
  }

  private async messageTrend(scope: TenantScope, range: AnalyticsRange): Promise<MessageAnalytics['trend']> {
    const window = currentWindow(range);
    const rows = await this.prisma.$queryRaw<Array<Record<string, unknown>>>(Prisma.sql`
      WITH series AS (${bucketSeries(window, range.bucket, range.timeZone)}),
      agg AS (
        SELECT ${bucketOf('m.created_at', range.bucket, range.timeZone)} AS b,
               count(*) FILTER (WHERE m.direction = 'INBOUND')::int AS inbound,
               count(*) FILTER (WHERE m.direction = 'OUTBOUND')::int AS outbound,
               ${OUTBOUND_DELIVERY_COLUMNS}
          FROM messages m
         WHERE ${tenantWhere('m', scope)} AND ${inWindow('m.created_at', window)}
         GROUP BY 1
      )
      SELECT ${bucketLabel('s.b', range.bucket)} AS bucket, a.inbound, a.outbound, a.delivered, a.read, a.failed
        FROM series s LEFT JOIN agg a ON a.b = s.b
       ORDER BY s.b`);
    return rows.map((row) => ({
      bucket: String(row.bucket),
      inbound: num(row.inbound),
      outbound: num(row.outbound),
      delivered: num(row.delivered),
      read: num(row.read),
      failed: num(row.failed),
    }));
  }

  private async sourceBreakdown(scope: TenantScope, window: Window): Promise<MessageAnalytics['sources']> {
    const rows = await this.prisma.$queryRaw<Array<Record<string, unknown>>>(Prisma.sql`
      SELECT source,
             count(*)::int AS outbound,
             count(*) FILTER (WHERE recorded)::int AS recorded,
             count(*) FILTER (WHERE status <> 'FAILED' AND (status IN ('DELIVERED', 'READ') OR delivered_at IS NOT NULL OR read_at IS NOT NULL))::int AS delivered,
             count(*) FILTER (WHERE status <> 'FAILED' AND (status = 'READ' OR read_at IS NOT NULL))::int AS read,
             count(*) FILTER (WHERE status = 'FAILED')::int AS failed
        FROM (
          SELECT ${messageSourceCase(scope)} AS source, m.source IS NOT NULL AS recorded, m.status, m.delivered_at, m.read_at
            FROM messages m
           WHERE ${tenantWhere('m', scope)} AND m.direction = 'OUTBOUND' AND ${inWindow('m.created_at', window)}
        ) classified
       GROUP BY source`);
    const found = new Map(rows.map((row) => [String(row.source), row]));
    return MESSAGE_SOURCES.map((source) => {
      const row = found.get(source);
      return {
        source,
        outbound: num(row?.outbound),
        recorded: num(row?.recorded),
        delivered: num(row?.delivered),
        read: num(row?.read),
        failed: num(row?.failed),
      };
    });
  }

  private async newContactCount(scope: TenantScope, window: Window): Promise<number> {
    const rows = await this.prisma.$queryRaw<Array<{ n: number }>>(Prisma.sql`
      SELECT count(*)::int AS n FROM contacts c
       WHERE ${tenantWhere('c', scope)} AND ${inWindow('c.created_at', window)}`);
    return num(rows[0]?.n);
  }

  private async activeConversationCount(scope: TenantScope, window: Window): Promise<number> {
    const rows = await this.prisma.$queryRaw<Array<{ n: number }>>(Prisma.sql`
      SELECT count(DISTINCT m.conversation_id)::int AS n FROM messages m
       WHERE ${tenantWhere('m', scope)} AND ${inWindow('m.created_at', window)}`);
    return num(rows[0]?.n);
  }

  private async firstResponseAverage(scope: TenantScope, window: Window): Promise<{ avg: number | null; count: number }> {
    const rows = await this.prisma.$queryRaw<Array<{ avg: unknown; n: unknown }>>(Prisma.sql`
      WITH ${humanResponseEventsCte(scope, window)}
      SELECT avg(response_ms) AS avg, count(*)::int AS n FROM period_events WHERE seq = 1`);
    return { avg: numOrNull(rows[0]?.avg), count: num(rows[0]?.n) };
  }

  // --- inbox ------------------------------------------------------------------

  public async inbox(scope: TenantScope, range: AnalyticsRange): Promise<InboxAnalytics> {
    const window = currentWindow(range);
    const [replyRows, responseRows, resolved, waitingRows, snapshotRows] = await Promise.all([
      this.prisma.$queryRaw<Array<Record<string, unknown>>>(Prisma.sql`
        SELECT count(*)::int AS replies, count(DISTINCT m.conversation_id)::int AS conversations
          FROM messages m
         WHERE ${tenantWhere('m', scope)} AND m.direction = 'OUTBOUND' AND m.created_by_user_id IS NOT NULL
           AND ${inWindow('m.created_at', window)}`),
      this.prisma.$queryRaw<Array<Record<string, unknown>>>(Prisma.sql`
        WITH ${humanResponseEventsCte(scope, window)}
        SELECT count(*) FILTER (WHERE seq = 1)::int AS first_responses,
               avg(response_ms) FILTER (WHERE seq = 1) AS avg_first,
               percentile_cont(0.5) WITHIN GROUP (ORDER BY response_ms) FILTER (WHERE seq = 1) AS median_first,
               count(*)::int AS responses,
               avg(response_ms) AS avg_all,
               percentile_cont(0.5) WITHIN GROUP (ORDER BY response_ms) AS median_all,
               ${Prisma.join(
                 RESPONSE_TIME_BUCKETS.map((bucket, index) => {
                   const lower = index === 0 ? 0 : (RESPONSE_TIME_BUCKETS[index - 1]?.maxMs ?? 0);
                   const alias = Prisma.raw(`b_${bucket.key}`);
                   return bucket.maxMs === null
                     ? Prisma.sql`count(*) FILTER (WHERE seq = 1 AND response_ms >= ${lower})::int AS ${alias}`
                     : Prisma.sql`count(*) FILTER (WHERE seq = 1 AND response_ms >= ${lower} AND response_ms < ${bucket.maxMs})::int AS ${alias}`;
                 }),
               )}
          FROM period_events`),
      this.resolvedCounts(scope, window),
      this.prisma.$queryRaw<Array<{ n: number }>>(Prisma.sql`
        SELECT count(*)::int AS n FROM conversations c
         WHERE ${tenantWhere('c', scope)} AND c.archived_at IS NULL
           AND ${inWindow('c.last_inbound_at', window)}
           AND (c.last_human_outbound_at IS NULL OR c.last_human_outbound_at < c.last_inbound_at)`),
      this.prisma.$queryRaw<Array<Record<string, unknown>>>(Prisma.sql`
        SELECT count(*) FILTER (WHERE c.status = 'OPEN')::int AS open,
               count(*) FILTER (WHERE c.status = 'PENDING')::int AS pending,
               count(*) FILTER (WHERE c.status = 'RESOLVED')::int AS resolved,
               count(*) FILTER (WHERE c.status = 'CLOSED')::int AS closed,
               count(*) FILTER (WHERE c.status IN ('OPEN', 'PENDING') AND c.assigned_to_user_id IS NOT NULL)::int AS assigned,
               count(*) FILTER (WHERE c.status IN ('OPEN', 'PENDING') AND c.assigned_to_user_id IS NULL)::int AS unassigned
          FROM conversations c
         WHERE ${tenantWhere('c', scope)} AND c.archived_at IS NULL`),
    ]);
    const replies = replyRows[0] ?? {};
    const responses = responseRows[0] ?? {};
    const snapshot = snapshotRows[0] ?? {};
    return {
      range,
      summary: {
        conversationsHandled: num(replies.conversations),
        humanReplies: num(replies.replies),
        firstResponses: num(responses.first_responses),
        avgFirstResponseMs: numOrNull(responses.avg_first),
        medianFirstResponseMs: numOrNull(responses.median_first),
        responses: num(responses.responses),
        avgResponseMs: numOrNull(responses.avg_all),
        medianResponseMs: numOrNull(responses.median_all),
        resolved: [...resolved.values()].reduce((sum, n) => sum + n, 0),
        awaitingHumanReply: num(waitingRows[0]?.n),
      },
      current: {
        open: num(snapshot.open),
        pending: num(snapshot.pending),
        resolved: num(snapshot.resolved),
        closed: num(snapshot.closed),
        assigned: num(snapshot.assigned),
        unassigned: num(snapshot.unassigned),
      },
      distribution: RESPONSE_TIME_BUCKETS.map((bucket) => ({
        key: bucket.key,
        label: bucket.label,
        count: num(responses[`b_${bucket.key}`]),
      })),
    };
  }

  /**
   * Conversations moved to Resolved in the window, per acting teammate, read
   * from the audit trail the team inbox writes on every status change. A
   * conversation resolved twice by one person counts once for them.
   */
  private async resolvedCounts(scope: TenantScope, window: Window, userIds?: string[]): Promise<Map<string, number>> {
    const rows = await this.prisma.$queryRaw<Array<{ user_id: string | null; n: number }>>(Prisma.sql`
      SELECT a.actor_user_id AS user_id, count(DISTINCT a.entity_id)::int AS n
        FROM audit_events a
       WHERE ${tenantWhere('a', scope)}
         AND a.action = 'conversations.status_changed' AND a.metadata->>'to' = 'RESOLVED'
         AND ${inWindow('a.occurred_at', window)}
         ${userIds ? Prisma.sql`AND a.actor_user_id = ANY(${userIds}::uuid[])` : Prisma.empty}
       GROUP BY a.actor_user_id`);
    return new Map(rows.map((row) => [row.user_id ?? '', num(row.n)]));
  }

  /**
   * One row per workspace member, paged by name. Stats for the page are
   * fetched in four set-based queries keyed by the page's user ids — never
   * one query per person — and every one of them is also tenant-scoped, so
   * a user id that belongs to another workspace matches nothing.
   */
  public async agents(scope: TenantScope, range: AnalyticsRange, query: AnalyticsTableQuery): Promise<AnalyticsPage<AgentAnalyticsRow>> {
    const window = currentWindow(range);
    const where = { organizationId: scope.organizationId, companyId: scope.companyId };
    const [total, members] = await Promise.all([
      this.prisma.companyMembership.count({ where }),
      this.prisma.companyMembership.findMany({
        where,
        select: { userId: true, role: true, status: true, user: { select: { displayName: true, email: true } } },
        orderBy: [{ user: { displayName: 'asc' } }, { user: { email: 'asc' } }],
        skip: (query.page - 1) * query.pageSize,
        take: query.pageSize,
      }),
    ]);
    const userIds = members.map((member) => member.userId);
    if (userIds.length === 0) return { range, rows: [], page: query.page, pageSize: query.pageSize, total };

    const [replyRows, responseRows, resolved, assignedRows] = await Promise.all([
      this.prisma.$queryRaw<Array<Record<string, unknown>>>(Prisma.sql`
        SELECT m.created_by_user_id AS user_id, count(*)::int AS replies, count(DISTINCT m.conversation_id)::int AS conversations
          FROM messages m
         WHERE ${tenantWhere('m', scope)} AND m.direction = 'OUTBOUND'
           AND m.created_by_user_id = ANY(${userIds}::uuid[])
           AND ${inWindow('m.created_at', window)}
         GROUP BY m.created_by_user_id`),
      this.prisma.$queryRaw<Array<Record<string, unknown>>>(Prisma.sql`
        WITH ${humanResponseEventsCte(scope, window)}
        SELECT user_id, count(*)::int AS first_responses, avg(response_ms) AS avg_first,
               percentile_cont(0.5) WITHIN GROUP (ORDER BY response_ms) AS median_first
          FROM period_events
         WHERE seq = 1 AND user_id = ANY(${userIds}::uuid[])
         GROUP BY user_id`),
      this.resolvedCounts(scope, window, userIds),
      this.prisma.$queryRaw<Array<Record<string, unknown>>>(Prisma.sql`
        SELECT c.assigned_to_user_id AS user_id, count(*)::int AS n
          FROM conversations c
         WHERE ${tenantWhere('c', scope)} AND c.archived_at IS NULL AND c.status IN ('OPEN', 'PENDING')
           AND c.assigned_to_user_id = ANY(${userIds}::uuid[])
         GROUP BY c.assigned_to_user_id`),
    ]);
    const byUser = (rows: Array<Record<string, unknown>>) => new Map(rows.map((row) => [String(row.user_id), row]));
    const replies = byUser(replyRows);
    const responses = byUser(responseRows);
    const assigned = byUser(assignedRows);

    return {
      range,
      page: query.page,
      pageSize: query.pageSize,
      total,
      rows: members.map((member) => {
        const reply = replies.get(member.userId);
        const response = responses.get(member.userId);
        return {
          userId: member.userId,
          name: member.user.displayName || member.user.email,
          role: member.role,
          membershipStatus: member.status,
          assignedOpen: num(assigned.get(member.userId)?.n),
          humanReplies: num(reply?.replies),
          conversationsHandled: num(reply?.conversations),
          resolved: resolved.get(member.userId) ?? 0,
          firstResponses: num(response?.first_responses),
          avgFirstResponseMs: numOrNull(response?.avg_first),
          medianFirstResponseMs: numOrNull(response?.median_first),
        };
      }),
    };
  }

  // --- AI ---------------------------------------------------------------------

  public async ai(scope: TenantScope, range: AnalyticsRange): Promise<AiAnalytics> {
    const window = currentWindow(range);
    const [agentCount, totalsRows, providerRows, errorRows] = await Promise.all([
      this.prisma.aiAgent.count({ where: { organizationId: scope.organizationId, companyId: scope.companyId } }),
      this.prisma.$queryRaw<Array<Record<string, unknown>>>(Prisma.sql`
        SELECT count(*)::int AS generations,
               count(*) FILTER (WHERE g.status = 'REPLIED')::int AS replied,
               count(*) FILTER (WHERE g.status = 'HANDOVER')::int AS handover,
               count(*) FILTER (WHERE g.status = 'NO_REPLY')::int AS no_reply,
               count(*) FILTER (WHERE g.status = 'FAILED')::int AS failed,
               count(*) FILTER (WHERE g.status = 'SKIPPED')::int AS skipped,
               count(*) FILTER (WHERE g.status = 'PENDING')::int AS pending,
               count(*) FILTER (WHERE g.outbound_message_id IS NOT NULL)::int AS replies_sent,
               count(*) FILTER (WHERE g.status = 'FAILED' AND g.error_code = ANY(${PROVIDER_FAILURE_CODES}))::int AS provider_failures,
               avg(g.latency_ms) AS avg_latency,
               coalesce(sum(g.prompt_tokens), 0)::bigint AS prompt_tokens,
               coalesce(sum(g.completion_tokens), 0)::bigint AS completion_tokens,
               coalesce(sum(coalesce(g.total_tokens, coalesce(g.prompt_tokens, 0) + coalesce(g.completion_tokens, 0))), 0)::bigint AS total_tokens
          FROM ai_generations g
         WHERE ${tenantWhere('g', scope)} AND ${inWindow('g.created_at', window)}`),
      this.prisma.$queryRaw<Array<Record<string, unknown>>>(Prisma.sql`
        SELECT g.provider, g.model, count(*)::int AS generations,
               count(*) FILTER (WHERE g.status = 'FAILED')::int AS failed,
               avg(g.latency_ms) AS avg_latency,
               coalesce(sum(coalesce(g.total_tokens, coalesce(g.prompt_tokens, 0) + coalesce(g.completion_tokens, 0))), 0)::bigint AS total_tokens
          FROM ai_generations g
         WHERE ${tenantWhere('g', scope)} AND ${inWindow('g.created_at', window)}
         GROUP BY g.provider, g.model
         ORDER BY generations DESC, g.provider, g.model
         LIMIT 20`),
      this.prisma.$queryRaw<Array<Record<string, unknown>>>(Prisma.sql`
        SELECT g.error_code, count(*)::int AS n
          FROM ai_generations g
         WHERE ${tenantWhere('g', scope)} AND ${inWindow('g.created_at', window)} AND g.error_code IS NOT NULL
         GROUP BY g.error_code
         ORDER BY n DESC, g.error_code
         LIMIT 10`),
    ]);
    const t = totalsRows[0] ?? {};
    const outcomes: AiOutcomeRow[] = (
      [
        ['REPLIED', t.replied],
        ['HANDOVER', t.handover],
        ['NO_REPLY', t.no_reply],
        ['FAILED', t.failed],
        ['SKIPPED', t.skipped],
        ['PENDING', t.pending],
      ] as const
    ).map(([status, count]) => ({ status, count: num(count) }));
    return {
      range,
      agentConfigured: agentCount > 0,
      totals: {
        generations: num(t.generations),
        replied: num(t.replied),
        handover: num(t.handover),
        noReply: num(t.no_reply),
        failed: num(t.failed),
        skipped: num(t.skipped),
        pending: num(t.pending),
        repliesSent: num(t.replies_sent),
        providerFailures: num(t.provider_failures),
        avgLatencyMs: numOrNull(t.avg_latency),
        promptTokens: num(t.prompt_tokens),
        completionTokens: num(t.completion_tokens),
        totalTokens: num(t.total_tokens),
      },
      outcomes,
      providers: providerRows.map((row) => ({
        provider: String(row.provider),
        model: String(row.model),
        generations: num(row.generations),
        failed: num(row.failed),
        avgLatencyMs: numOrNull(row.avg_latency),
        totalTokens: num(row.total_tokens),
      })),
      errors: errorRows.map((row) => ({ errorCode: String(row.error_code), count: num(row.n) })),
      knowledgeHits: null,
    };
  }

  // --- automations --------------------------------------------------------------

  public async automations(scope: TenantScope, range: AnalyticsRange): Promise<AutomationAnalytics> {
    const window = currentWindow(range);
    const [totalsRows, trendRows, activeAutomations] = await Promise.all([
      this.prisma.$queryRaw<Array<Record<string, unknown>>>(Prisma.sql`
        SELECT count(*)::int AS runs,
               count(*) FILTER (WHERE r.status = 'COMPLETED')::int AS completed,
               count(*) FILTER (WHERE r.status = 'FAILED')::int AS failed,
               count(*) FILTER (WHERE r.status = 'CANCELLED')::int AS cancelled,
               count(*) FILTER (WHERE r.status = 'RUNNING')::int AS running,
               count(*) FILTER (WHERE r.status = 'WAITING')::int AS waiting,
               avg(EXTRACT(EPOCH FROM (r.completed_at - r.started_at)) * 1000)
                 FILTER (WHERE r.status = 'COMPLETED' AND r.completed_at IS NOT NULL) AS avg_duration,
               coalesce(sum(r.steps_executed), 0)::int AS steps
          FROM automation_runs r
         WHERE ${tenantWhere('r', scope)} AND ${inWindow('r.started_at', window)}`),
      this.prisma.$queryRaw<Array<Record<string, unknown>>>(Prisma.sql`
        WITH series AS (${bucketSeries(window, range.bucket, range.timeZone)}),
        agg AS (
          SELECT ${bucketOf('r.started_at', range.bucket, range.timeZone)} AS b,
                 count(*) FILTER (WHERE r.status = 'COMPLETED')::int AS completed,
                 count(*) FILTER (WHERE r.status = 'FAILED')::int AS failed
            FROM automation_runs r
           WHERE ${tenantWhere('r', scope)} AND ${inWindow('r.started_at', window)}
           GROUP BY 1
        )
        SELECT ${bucketLabel('s.b', range.bucket)} AS bucket, a.completed, a.failed
          FROM series s LEFT JOIN agg a ON a.b = s.b
         ORDER BY s.b`),
      this.prisma.automation.count({
        where: { organizationId: scope.organizationId, companyId: scope.companyId, status: 'ACTIVE' },
      }),
    ]);
    const t = totalsRows[0] ?? {};
    const completed = num(t.completed);
    const failed = num(t.failed);
    const cancelled = num(t.cancelled);
    return {
      range,
      totals: {
        runs: num(t.runs),
        completed,
        failed,
        cancelled,
        running: num(t.running),
        waiting: num(t.waiting),
        completionRate: ratio(completed, completed + failed + cancelled),
        avgDurationMs: numOrNull(t.avg_duration),
        stepsExecuted: num(t.steps),
        activeAutomations,
      },
      trend: trendRows.map((row) => ({ bucket: String(row.bucket), completed: num(row.completed), failed: num(row.failed) })),
    };
  }

  /**
   * Automations that are live (or were) — a DRAFT has never been published
   * and cannot run, so it only appears if it somehow has runs in the period.
   */
  public async automationRows(
    scope: TenantScope,
    range: AnalyticsRange,
    query: AnalyticsTableQuery,
  ): Promise<AnalyticsPage<AutomationAnalyticsRow>> {
    const window = currentWindow(range);
    const base = Prisma.sql`
      WITH period_runs AS (
        SELECT r.automation_id,
               count(*)::int AS runs,
               count(*) FILTER (WHERE r.status = 'COMPLETED')::int AS completed,
               count(*) FILTER (WHERE r.status = 'FAILED')::int AS failed,
               count(*) FILTER (WHERE r.status = 'CANCELLED')::int AS cancelled,
               avg(EXTRACT(EPOCH FROM (r.completed_at - r.started_at)) * 1000)
                 FILTER (WHERE r.status = 'COMPLETED' AND r.completed_at IS NOT NULL) AS avg_duration
          FROM automation_runs r
         WHERE ${tenantWhere('r', scope)} AND ${inWindow('r.started_at', window)}
         GROUP BY r.automation_id
      ),
      listed AS (
        SELECT a.id, a.name, a.status, coalesce(p.runs, 0) AS runs, coalesce(p.completed, 0) AS completed,
               coalesce(p.failed, 0) AS failed, coalesce(p.cancelled, 0) AS cancelled, p.avg_duration
          FROM automations a
          LEFT JOIN period_runs p ON p.automation_id = a.id
         WHERE ${tenantWhere('a', scope)} AND (a.status <> 'DRAFT' OR p.runs IS NOT NULL)
      )`;
    const [countRows, rows] = await Promise.all([
      this.prisma.$queryRaw<Array<{ n: number }>>(Prisma.sql`${base} SELECT count(*)::int AS n FROM listed`),
      this.prisma.$queryRaw<Array<Record<string, unknown>>>(Prisma.sql`${base}
        SELECT l.*, (
          SELECT max(r.started_at) FROM automation_runs r
           WHERE ${tenantWhere('r', scope)} AND r.automation_id = l.id
        ) AS last_run_at
          FROM listed l
         ORDER BY l.runs DESC, l.name ASC, l.id
         LIMIT ${query.pageSize} OFFSET ${(query.page - 1) * query.pageSize}`),
    ]);
    return {
      range,
      page: query.page,
      pageSize: query.pageSize,
      total: num(countRows[0]?.n),
      rows: rows.map((row) => {
        const completed = num(row.completed);
        const failed = num(row.failed);
        return {
          automationId: String(row.id),
          name: String(row.name),
          status: String(row.status),
          runs: num(row.runs),
          completed,
          failed,
          completionRate: ratio(completed, completed + failed + num(row.cancelled)),
          avgDurationMs: numOrNull(row.avg_duration),
          lastRunAt: row.last_run_at instanceof Date ? row.last_run_at.toISOString() : null,
        };
      }),
    };
  }

  /**
   * Failed runs that started in the period — the same population as the
   * "failed" total, so the table and the card always agree. The failing
   * step supplies the node type; the text is the run's stored safe message,
   * scrubbed once more by safeFailureSummary.
   */
  public async automationFailures(
    scope: TenantScope,
    range: AnalyticsRange,
    query: AnalyticsTableQuery,
  ): Promise<AnalyticsPage<AutomationFailureRow>> {
    const window = currentWindow(range);
    const where = Prisma.sql`${tenantWhere('r', scope)} AND r.status = 'FAILED' AND ${inWindow('r.started_at', window)}`;
    const [countRows, rows] = await Promise.all([
      this.prisma.$queryRaw<Array<{ n: number }>>(Prisma.sql`SELECT count(*)::int AS n FROM automation_runs r WHERE ${where}`),
      this.prisma.$queryRaw<Array<Record<string, unknown>>>(Prisma.sql`
        SELECT r.id, r.automation_id, a.name, coalesce(r.completed_at, r.updated_at) AS failed_at,
               step.node_type, coalesce(r.error_code, step.error_code) AS error_code,
               coalesce(r.error_message, step.error_message) AS error_message
          FROM automation_runs r
          JOIN automations a ON a.id = r.automation_id AND ${tenantWhere('a', scope)}
          LEFT JOIN LATERAL (
            SELECT s.node_type, s.error_code, s.error_message FROM automation_step_runs s
             WHERE s.automation_run_id = r.id AND s.status = 'FAILED' AND ${tenantWhere('s', scope)}
             ORDER BY s.started_at DESC LIMIT 1
          ) step ON TRUE
         WHERE ${where}
         ORDER BY failed_at DESC, r.id
         LIMIT ${query.pageSize} OFFSET ${(query.page - 1) * query.pageSize}`),
    ]);
    return {
      range,
      page: query.page,
      pageSize: query.pageSize,
      total: num(countRows[0]?.n),
      rows: rows.map((row) => ({
        runId: String(row.id),
        automationId: String(row.automation_id),
        automationName: String(row.name),
        failedAt: row.failed_at instanceof Date ? row.failed_at.toISOString() : String(row.failed_at),
        nodeType: row.node_type ? String(row.node_type) : null,
        errorCode: row.error_code ? String(row.error_code) : null,
        errorSummary: safeFailureSummary(row.error_message ? String(row.error_message) : null),
      })),
    };
  }

  // --- campaigns & templates ------------------------------------------------------

  public async campaigns(scope: TenantScope, range: AnalyticsRange): Promise<CampaignAnalytics> {
    const window = currentWindow(range);
    const rows = await this.prisma.$queryRaw<Array<Record<string, unknown>>>(Prisma.sql`
      WITH launched AS (
        SELECT c.id FROM campaigns c
         WHERE ${tenantWhere('c', scope)} AND c.channel = 'WHATSAPP' AND ${inWindow('c.started_at', window)}
      )
      SELECT (SELECT count(*)::int FROM launched) AS launched, ${recipientColumns()}
        FROM campaign_recipients cr
       WHERE ${tenantWhere('cr', scope)} AND cr.campaign_id IN (SELECT id FROM launched)`);
    const t = rows[0] ?? {};
    const counts = recipientCounts(t);
    return {
      range,
      totals: { launched: num(t.launched), ...counts },
      rates: deliveryRates(counts),
    };
  }

  public async campaignRows(
    scope: TenantScope,
    range: AnalyticsRange,
    query: AnalyticsTableQuery,
  ): Promise<AnalyticsPage<CampaignAnalyticsRow>> {
    const window = currentWindow(range);
    const where: Prisma.CampaignWhereInput = {
      organizationId: scope.organizationId,
      companyId: scope.companyId,
      channel: 'WHATSAPP',
      startedAt: { gte: window.start, lt: window.end },
    };
    const [total, campaigns] = await Promise.all([
      this.prisma.campaign.count({ where }),
      this.prisma.campaign.findMany({
        where,
        select: { id: true, name: true, status: true, createdAt: true, startedAt: true },
        orderBy: [{ startedAt: 'desc' }, { id: 'asc' }],
        skip: (query.page - 1) * query.pageSize,
        take: query.pageSize,
      }),
    ]);
    const ids = campaigns.map((campaign) => campaign.id);
    const stats =
      ids.length === 0
        ? []
        : await this.prisma.$queryRaw<Array<Record<string, unknown>>>(Prisma.sql`
            SELECT cr.campaign_id, ${recipientColumns()}
              FROM campaign_recipients cr
             WHERE ${tenantWhere('cr', scope)} AND cr.campaign_id = ANY(${ids}::uuid[])
             GROUP BY cr.campaign_id`);
    const byCampaign = new Map(stats.map((row) => [String(row.campaign_id), row]));
    return {
      range,
      page: query.page,
      pageSize: query.pageSize,
      total,
      rows: campaigns.map((campaign) => {
        const counts = recipientCounts(byCampaign.get(campaign.id) ?? {});
        return {
          campaignId: campaign.id,
          name: campaign.name,
          status: campaign.status,
          createdAt: campaign.createdAt.toISOString(),
          startedAt: campaign.startedAt?.toISOString() ?? null,
          recipients: counts.recipients,
          sent: counts.sent,
          delivered: counts.delivered,
          read: counts.read,
          failed: counts.failed,
          pending: counts.pending,
          ...deliveryRates(counts),
        };
      }),
    };
  }

  /**
   * Template performance, attributed only through Message.templateId — set
   * by every template send path (Inbox, campaigns, automations, public API).
   * Message text is never parsed to guess a template.
   */
  public async templateRows(
    scope: TenantScope,
    range: AnalyticsRange,
    query: AnalyticsTableQuery,
  ): Promise<AnalyticsPage<TemplateAnalyticsRow>> {
    const window = currentWindow(range);
    const base = Prisma.sql`
      WITH per_template AS (
        SELECT m.template_id,
               count(*)::int AS sends,
               ${OUTBOUND_DELIVERY_COLUMNS}
          FROM messages m
         WHERE ${tenantWhere('m', scope)} AND m.direction = 'OUTBOUND' AND m.template_id IS NOT NULL
           AND ${inWindow('m.created_at', window)}
         GROUP BY m.template_id
      )`;
    const [countRows, rows] = await Promise.all([
      this.prisma.$queryRaw<Array<{ n: number }>>(Prisma.sql`${base} SELECT count(*)::int AS n FROM per_template`),
      this.prisma.$queryRaw<Array<Record<string, unknown>>>(Prisma.sql`${base}
        SELECT p.*, t.name, t.language
          FROM per_template p
          JOIN whatsapp_templates t ON t.id = p.template_id AND ${tenantWhere('t', scope)}
         ORDER BY p.sends DESC, t.name, t.id
         LIMIT ${query.pageSize} OFFSET ${(query.page - 1) * query.pageSize}`),
    ]);
    return {
      range,
      page: query.page,
      pageSize: query.pageSize,
      total: num(countRows[0]?.n),
      rows: rows.map((row) => {
        const delivered = num(row.delivered);
        const read = num(row.read);
        const failed = num(row.failed);
        return {
          templateId: String(row.template_id),
          name: String(row.name),
          language: String(row.language),
          sends: num(row.sends),
          delivered,
          read,
          failed,
          ...deliveryRates({ attempted: num(row.sent) + failed, delivered, read, failed }),
        };
      }),
    };
  }

  // --- audience -----------------------------------------------------------------

  public async audience(scope: TenantScope, range: AnalyticsRange): Promise<AudienceAnalytics> {
    const window = currentWindow(range);
    const [totalRows, activityRows, growthRows, tagRows] = await Promise.all([
      this.prisma.$queryRaw<Array<Record<string, unknown>>>(Prisma.sql`
        SELECT count(*)::int AS contacts,
               count(*) FILTER (WHERE ${inWindow('c.created_at', window)})::int AS new_contacts
          FROM contacts c WHERE ${tenantWhere('c', scope)}`),
      this.prisma.$queryRaw<Array<Record<string, unknown>>>(Prisma.sql`
        SELECT count(DISTINCT m.contact_id)::int AS active,
               count(DISTINCT m.contact_id) FILTER (WHERE m.direction = 'INBOUND')::int AS with_inbound,
               count(DISTINCT m.contact_id) FILTER (WHERE m.direction = 'OUTBOUND')::int AS with_outbound
          FROM messages m
         WHERE ${tenantWhere('m', scope)} AND ${inWindow('m.created_at', window)}`),
      this.prisma.$queryRaw<Array<Record<string, unknown>>>(Prisma.sql`
        WITH series AS (${bucketSeries(window, range.bucket, range.timeZone)}),
        agg AS (
          SELECT ${bucketOf('c.created_at', range.bucket, range.timeZone)} AS b, count(*)::int AS n
            FROM contacts c
           WHERE ${tenantWhere('c', scope)} AND ${inWindow('c.created_at', window)}
           GROUP BY 1
        )
        SELECT ${bucketLabel('s.b', range.bucket)} AS bucket, a.n
          FROM series s LEFT JOIN agg a ON a.b = s.b
         ORDER BY s.b`),
      this.prisma.$queryRaw<Array<Record<string, unknown>>>(Prisma.sql`
        SELECT t.id, t.name, t.color, count(a.id)::int AS contacts
          FROM contact_tags t
          LEFT JOIN contact_tag_assignments a ON a.tag_id = t.id AND ${tenantWhere('a', scope)}
         WHERE ${tenantWhere('t', scope)}
         GROUP BY t.id, t.name, t.color
         ORDER BY contacts DESC, t.name
         LIMIT 8`),
    ]);
    const totals = totalRows[0] ?? {};
    const activity = activityRows[0] ?? {};
    return {
      range,
      totals: {
        contacts: num(totals.contacts),
        newContacts: num(totals.new_contacts),
        active: num(activity.active),
        withInbound: num(activity.with_inbound),
        withOutbound: num(activity.with_outbound),
      },
      growth: growthRows.map((row) => ({ bucket: String(row.bucket), newContacts: num(row.n) })),
      topTags: tagRows.map((row) => ({
        tagId: String(row.id),
        name: String(row.name),
        color: String(row.color),
        contacts: num(row.contacts),
      })),
    };
  }

  // --- quota --------------------------------------------------------------------

  /**
   * The quota month is the UTC calendar month the reservation ledger counts,
   * regardless of the page's date range — the numbers here must reconcile
   * with the usage meter, not with the analytics filter.
   */
  public async quotaUsage(scope: TenantScope, now: Date = new Date()): Promise<QuotaAnalytics> {
    const periodStart = outboundUsagePeriodStart(now);
    const periodEnd = outboundUsagePeriodEnd(now);
    const window = { start: periodStart, end: periodEnd };
    const [usage, dailyRows, sources] = await Promise.all([
      this.quota.usage(scope.organizationId, scope.companyId, now),
      this.prisma.$queryRaw<Array<Record<string, unknown>>>(Prisma.sql`
        WITH series AS (${bucketSeries({ start: periodStart, end: new Date(Math.min(periodEnd.getTime(), now.getTime() + 1)) }, 'day', 'UTC')}),
        agg AS (
          SELECT ${bucketOf('m.created_at', 'day', 'UTC')} AS b, count(*)::int AS n
            FROM messages m
           WHERE ${tenantWhere('m', scope)} AND m.direction = 'OUTBOUND' AND ${inWindow('m.created_at', window)}
           GROUP BY 1
        )
        SELECT ${bucketLabel('s.b', 'day')} AS bucket, a.n FROM series s LEFT JOIN agg a ON a.b = s.b ORDER BY s.b`),
      this.sourceBreakdown(scope, window),
    ]);
    return {
      usage,
      percentUsed: usage.limit === null ? null : usage.limit === 0 ? (usage.used > 0 ? 1 : 0) : usage.used / usage.limit,
      periodStart: periodStart.toISOString(),
      periodEnd: periodEnd.toISOString(),
      daily: dailyRows.map((row) => ({ date: String(row.bucket), outbound: num(row.n) })),
      sources: sources.map((row) => ({ source: row.source, outbound: row.outbound })),
      outboundEvents: sources.reduce((sum, row) => sum + row.outbound, 0),
    };
  }
}

function currentWindow(range: AnalyticsRange): Window {
  return { start: new Date(range.start), end: new Date(range.end) };
}

function previousWindow(range: AnalyticsRange): Window {
  return { start: new Date(range.previousStart), end: new Date(range.previousEnd) };
}

/** Recipient-state counters for WhatsApp campaign recipients aliased `cr`. */
function recipientColumns(): Prisma.Sql {
  return Prisma.sql`
    count(*)::int AS recipients,
    count(*) FILTER (WHERE cr.status IN ('QUEUED', 'SENDING'))::int AS pending,
    count(*) FILTER (WHERE cr.status IN ('SENT', 'DELIVERED', 'READ'))::int AS sent,
    count(*) FILTER (
      WHERE cr.status <> 'FAILED' AND (cr.status IN ('DELIVERED', 'READ') OR cr.delivered_at IS NOT NULL OR cr.read_at IS NOT NULL)
    )::int AS delivered,
    count(*) FILTER (WHERE cr.status <> 'FAILED' AND (cr.status = 'READ' OR cr.read_at IS NOT NULL))::int AS read,
    count(*) FILTER (WHERE cr.status = 'FAILED')::int AS failed`;
}

function recipientCounts(row: Record<string, unknown>) {
  const sent = num(row.sent);
  const failed = num(row.failed);
  return {
    recipients: num(row.recipients),
    pending: num(row.pending),
    sent,
    attempted: sent + failed,
    delivered: num(row.delivered),
    read: num(row.read),
    failed,
  };
}

