import { Prisma } from '@cloudvision/database';
import type { AnalyticsBucket } from '@cloudvision/shared';

/**
 * SQL building blocks shared by every analytics query.
 *
 * Each fragment takes the tenant scope explicitly and puts it in every
 * sub-select, so no report can read across workspaces even through a
 * correlated lookup (campaign recipients, AI generations, automation steps,
 * API idempotency keys). Values are always bound parameters — only the
 * fixed identifiers below are ever spliced into SQL text.
 */

export interface TenantScope {
  organizationId: string;
  companyId: string;
}

export interface Window {
  start: Date;
  end: Date;
}

/** `alias.organization_id = … AND alias.company_id = …` */
export function tenantWhere(alias: string, scope: TenantScope): Prisma.Sql {
  const table = Prisma.raw(alias);
  return Prisma.sql`${table}.organization_id = ${scope.organizationId}::uuid AND ${table}.company_id = ${scope.companyId}::uuid`;
}

/** An instant as an explicit timestamptz, independent of session time zone. */
export function ts(instant: Date): Prisma.Sql {
  return Prisma.sql`${instant.toISOString()}::timestamptz`;
}

/** `column >= start AND column < end` — start inclusive, end exclusive. */
export function inWindow(column: string, window: Window): Prisma.Sql {
  const col = Prisma.raw(column);
  return Prisma.sql`${col} >= ${ts(window.start)} AND ${col} < ${ts(window.end)}`;
}

const BUCKET_LABEL_FORMAT: Record<AnalyticsBucket, string> = {
  hour: 'YYYY-MM-DD"T"HH24:00',
  day: 'YYYY-MM-DD',
  week: 'YYYY-MM-DD',
};

/** The wall-clock bucket an instant falls in, in the workspace's zone. */
export function bucketOf(column: string, bucket: AnalyticsBucket, timeZone: string): Prisma.Sql {
  return Prisma.sql`date_trunc(${bucket}, ${Prisma.raw(column)} AT TIME ZONE ${timeZone})`;
}

export function bucketLabel(column: string, bucket: AnalyticsBucket): Prisma.Sql {
  return Prisma.sql`to_char(${Prisma.raw(column)}, ${BUCKET_LABEL_FORMAT[bucket]})`;
}

/**
 * Every bucket in the window, so a quiet day is a 0 rather than a gap in the
 * chart. Generated in the workspace's zone, from the same truncation the
 * aggregates use, so labels and counts always line up.
 */
export function bucketSeries(window: Window, bucket: AnalyticsBucket, timeZone: string): Prisma.Sql {
  return Prisma.sql`
    SELECT generate_series(
      date_trunc(${bucket}, ${ts(window.start)} AT TIME ZONE ${timeZone}),
      (${ts(window.end)} AT TIME ZONE ${timeZone}) - interval '1 microsecond',
      ${`1 ${bucket}`}::interval
    ) AS b`;
}

/**
 * Where an outbound message came from (see MESSAGE_SOURCES in
 * @cloudvision/shared for the full rules).
 *
 * The stored `messages.source` column always wins: every send path writes
 * it at creation, so a row that has it is attributed exactly. Only rows that
 * predate the column (source IS NULL) fall back to proof from durable links,
 * in precedence order: a campaign/AI/automation/API link beats the user
 * column because those paths all send with a null user anyway, and an AI
 * node inside an automation is reported as AI — the generation is what
 * sent it. Nothing is ever inferred from message text.
 *
 * `m` must be the messages alias. The IN (sub-select) form lets Postgres
 * hash each tenant's link set once per query instead of probing per row,
 * and the fallback is only evaluated for rows without a stored source.
 */
export function messageSourceCase(scope: TenantScope): Prisma.Sql {
  return Prisma.sql`CASE
    WHEN m.source IS NOT NULL THEN m.source::text
    WHEN m.meta_message_id IS NOT NULL AND m.meta_message_id IN (
      SELECT cr.meta_message_id FROM campaign_recipients cr
       WHERE ${tenantWhere('cr', scope)} AND cr.meta_message_id IS NOT NULL
    ) THEN 'CAMPAIGN'
    WHEN m.id IN (
      SELECT g.outbound_message_id FROM ai_generations g
       WHERE ${tenantWhere('g', scope)} AND g.outbound_message_id IS NOT NULL
    ) THEN 'AI_AGENT'
    WHEN m.id::text IN (
      SELECT s.output->>'messageId' FROM automation_step_runs s
       WHERE ${tenantWhere('s', scope)}
         AND s.node_type IN ('ACTION_SEND_TEXT', 'ACTION_SEND_TEMPLATE')
         AND s.output->>'messageId' IS NOT NULL
    ) THEN 'AUTOMATION'
    WHEN m.client_request_id IS NOT NULL AND m.client_request_id IN (
      SELECT k.client_request_id FROM api_idempotency_keys k WHERE ${tenantWhere('k', scope)}
    ) THEN 'PUBLIC_API'
    WHEN m.created_by_user_id IS NOT NULL THEN 'HUMAN_INBOX'
    ELSE 'OTHER'
  END`;
}

/** Outbound delivery counters over messages aliased `m`. */
export const OUTBOUND_DELIVERY_COLUMNS = Prisma.sql`
  count(*) FILTER (WHERE m.direction = 'OUTBOUND' AND m.status = 'PENDING')::int AS pending,
  count(*) FILTER (WHERE m.direction = 'OUTBOUND' AND m.status IN ('SENT', 'DELIVERED', 'READ'))::int AS sent,
  count(*) FILTER (
    WHERE m.direction = 'OUTBOUND' AND m.status <> 'FAILED'
      AND (m.status IN ('DELIVERED', 'READ') OR m.delivered_at IS NOT NULL OR m.read_at IS NOT NULL)
  )::int AS delivered,
  count(*) FILTER (
    WHERE m.direction = 'OUTBOUND' AND m.status <> 'FAILED' AND (m.status = 'READ' OR m.read_at IS NOT NULL)
  )::int AS read,
  count(*) FILTER (WHERE m.direction = 'OUTBOUND' AND m.status = 'FAILED')::int AS failed`;

/**
 * Human response events, with the exact rule the Inbox records live
 * (InboxService.humanResponseUpdate): a reply by a signed-in teammate
 * counts as a response only when a customer message was waiting — the
 * latest inbound came after the previous human reply. The duration runs
 * from that latest inbound. AI, automation, campaign and API sends carry no
 * user and so can never be a human response, nor close the wait.
 *
 * `seq = 1` is the conversation's first-ever human response, which is what
 * Conversation.firstHumanResponseMs stores — recomputed here from messages
 * because the stored column has no timestamp and so cannot be filtered by
 * period.
 *
 * Only conversations with a human reply inside the window are scanned, so
 * the cost follows the period's activity, not the workspace's history.
 */
export function humanResponseEventsCte(scope: TenantScope, window: Window): Prisma.Sql {
  return Prisma.sql`
    active_conversations AS (
      SELECT DISTINCT m.conversation_id
        FROM messages m
       WHERE ${tenantWhere('m', scope)}
         AND m.direction = 'OUTBOUND' AND m.created_by_user_id IS NOT NULL
         AND ${inWindow('m.created_at', window)}
    ),
    ordered AS (
      SELECT m.id, m.conversation_id, m.direction, m.created_by_user_id, m.created_at,
             max(m.created_at) FILTER (WHERE m.direction = 'INBOUND') OVER w AS last_inbound_before,
             max(m.created_at) FILTER (WHERE m.direction = 'OUTBOUND' AND m.created_by_user_id IS NOT NULL) OVER w
               AS previous_human_before
        FROM messages m
       WHERE ${tenantWhere('m', scope)}
         AND m.conversation_id IN (SELECT conversation_id FROM active_conversations)
         AND m.created_at < ${ts(window.end)}
      WINDOW w AS (PARTITION BY m.conversation_id ORDER BY m.created_at, m.id
                   ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING)
    ),
    response_events AS (
      SELECT conversation_id, created_by_user_id AS user_id, created_at,
             (EXTRACT(EPOCH FROM (created_at - last_inbound_before)) * 1000)::bigint AS response_ms,
             row_number() OVER (PARTITION BY conversation_id ORDER BY created_at, id) AS seq
        FROM ordered
       WHERE direction = 'OUTBOUND' AND created_by_user_id IS NOT NULL
         AND last_inbound_before IS NOT NULL
         AND (previous_human_before IS NULL OR previous_human_before < last_inbound_before)
    ),
    period_events AS (
      SELECT * FROM response_events WHERE ${inWindow('created_at', window)}
    )`;
}

/** Postgres returns numeric aggregates as strings/Decimals; normalise. */
export function num(value: unknown): number {
  if (value === null || value === undefined) return 0;
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : 0;
}

export function numOrNull(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? Math.round(n) : null;
}
