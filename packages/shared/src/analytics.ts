import { z } from 'zod';
import type { OutboundMessageUsage } from './outbound-message-quota';

/**
 * Analytics & reporting: date ranges, metric definitions and the response
 * shapes the API returns and the web renders.
 *
 * Kept in its own module (and package export) so the browser can import the
 * range helpers and formulas without pulling in anything Node-only, and so
 * the API and the web can never disagree about what a "delivery rate" is.
 *
 * Every figure is computed from durable rows that already exist — messages,
 * conversations, AI generations, automation runs, campaign recipients, the
 * audit trail and the outbound quota ledger. Nothing here invents a metric
 * the data cannot support; where history is incomplete the response says so.
 */

// --- date ranges ------------------------------------------------------------

export const ANALYTICS_RANGE_PRESETS = [
  'today',
  'yesterday',
  'last_7_days',
  'last_30_days',
  'this_month',
  'last_month',
  'custom',
] as const;
export type AnalyticsRangePreset = (typeof ANALYTICS_RANGE_PRESETS)[number];

export const ANALYTICS_RANGE_LABELS: Record<AnalyticsRangePreset, string> = {
  today: 'Today',
  yesterday: 'Yesterday',
  last_7_days: 'Last 7 days',
  last_30_days: 'Last 30 days',
  this_month: 'This month',
  last_month: 'Last month',
  custom: 'Custom range',
};

export const DEFAULT_ANALYTICS_RANGE: AnalyticsRangePreset = 'last_30_days';

/**
 * The longest window one request may aggregate. Multi-year reporting is a
 * separate design (pre-aggregation), not a bigger number here.
 */
export const ANALYTICS_MAX_RANGE_DAYS = 366;

export const ANALYTICS_MAX_PAGE_SIZE = 100;
export const ANALYTICS_DEFAULT_PAGE_SIZE = 20;

/** Hard ceiling on rows in one CSV export. */
export const ANALYTICS_EXPORT_MAX_ROWS = 5000;

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function isRealDate(value: string): boolean {
  if (!ISO_DATE.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number) as [number, number, number];
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}

const isoDate = z.string().trim().refine(isRealDate, 'Dates must be real calendar dates in YYYY-MM-DD format.');

/**
 * `from`/`to` are inclusive calendar dates in the workspace's time zone and
 * are only read for `range=custom`. Cross-field rules (order, length, not in
 * the future) need the time zone and are applied by resolveAnalyticsRange.
 */
export const analyticsRangeQuerySchema = z.object({
  range: z.enum(ANALYTICS_RANGE_PRESETS).optional().default(DEFAULT_ANALYTICS_RANGE),
  from: isoDate.optional(),
  to: isoDate.optional(),
});
export type AnalyticsRangeQuery = z.output<typeof analyticsRangeQuerySchema>;

export const analyticsTableQuerySchema = analyticsRangeQuerySchema.extend({
  page: z.coerce.number().int().min(1).max(10_000).optional().default(1),
  pageSize: z.coerce.number().int().min(1).max(ANALYTICS_MAX_PAGE_SIZE).optional().default(ANALYTICS_DEFAULT_PAGE_SIZE),
});
export type AnalyticsTableQuery = z.output<typeof analyticsTableQuerySchema>;

export const ANALYTICS_EXPORT_REPORTS = ['messages', 'agents', 'campaigns', 'ai', 'automations'] as const;
export type AnalyticsExportReport = (typeof ANALYTICS_EXPORT_REPORTS)[number];

export type AnalyticsBucket = 'hour' | 'day' | 'week';

export interface AnalyticsRange {
  preset: AnalyticsRangePreset;
  timeZone: string;
  /** Inclusive first and last calendar day, in `timeZone`. */
  from: string;
  to: string;
  days: number;
  /** Absolute instants: `start` inclusive, `end` exclusive. */
  start: string;
  end: string;
  /**
   * The comparison window: the equal-length period immediately before. When
   * the selected period is still in progress (Today, This month) it covers
   * only the same elapsed span, so a half-finished day is never compared
   * with a whole one.
   */
  previousStart: string;
  previousEnd: string;
  bucket: AnalyticsBucket;
}

export class AnalyticsRangeError extends Error {}

export function isValidTimeZone(timeZone: string): boolean {
  if (!timeZone) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone }).format(0);
    return true;
  } catch {
    return false;
  }
}

/** Calendar date (YYYY-MM-DD) of an instant as seen in `timeZone`. */
export function calendarDateIn(instant: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(instant);
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

/** Milliseconds `timeZone` is ahead of UTC at `instant`. */
function zoneOffsetMs(instant: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(instant));
  const get = (type: string) => Number(parts.find((part) => part.type === type)?.value ?? 0);
  const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'));
  return asUtc - Math.floor(instant / 1000) * 1000;
}

/**
 * The instant local midnight begins on `date` in `timeZone`. Two passes
 * settle the offset across a DST transition on that day.
 */
export function zonedMidnight(date: string, timeZone: string): Date {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  const wallClock = Date.UTC(y, m - 1, d);
  let instant = wallClock - zoneOffsetMs(wallClock, timeZone);
  instant = wallClock - zoneOffsetMs(instant, timeZone);
  return new Date(instant);
}

export function addDays(date: string, days: number): string {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

function daysBetweenInclusive(from: string, to: string): number {
  const [fy, fm, fd] = from.split('-').map(Number) as [number, number, number];
  const [ty, tm, td] = to.split('-').map(Number) as [number, number, number];
  return Math.round((Date.UTC(ty, tm - 1, td) - Date.UTC(fy, fm - 1, fd)) / 86_400_000) + 1;
}

function firstOfMonth(date: string): string {
  return `${date.slice(0, 7)}-01`;
}

/**
 * Turns a range query into absolute UTC boundaries for the workspace's time
 * zone. Aggregation always happens on these instants; display bucketing
 * uses the same zone, so a message at 23:30 local time is counted on the
 * day the workspace saw it, never the UTC day.
 */
export function resolveAnalyticsRange(
  query: AnalyticsRangeQuery,
  timeZone: string,
  now: Date = new Date(),
): AnalyticsRange {
  const zone = isValidTimeZone(timeZone) ? timeZone : 'UTC';
  const today = calendarDateIn(now, zone);
  let from: string;
  let to: string;

  switch (query.range) {
    case 'today':
      from = today;
      to = today;
      break;
    case 'yesterday':
      from = addDays(today, -1);
      to = from;
      break;
    case 'last_7_days':
      from = addDays(today, -6);
      to = today;
      break;
    case 'last_30_days':
      from = addDays(today, -29);
      to = today;
      break;
    case 'this_month':
      from = firstOfMonth(today);
      to = today;
      break;
    case 'last_month': {
      const lastDayOfPreviousMonth = addDays(firstOfMonth(today), -1);
      from = firstOfMonth(lastDayOfPreviousMonth);
      to = lastDayOfPreviousMonth;
      break;
    }
    case 'custom': {
      if (!query.from || !query.to) {
        throw new AnalyticsRangeError('A custom range needs both a start and an end date.');
      }
      from = query.from;
      to = query.to;
      if (from > to) throw new AnalyticsRangeError('The start date must be on or before the end date.');
      if (from > today) throw new AnalyticsRangeError('The range cannot start in the future.');
      if (to > today) to = today;
      if (daysBetweenInclusive(from, to) > ANALYTICS_MAX_RANGE_DAYS) {
        throw new AnalyticsRangeError(`Choose a range of at most ${ANALYTICS_MAX_RANGE_DAYS} days.`);
      }
      break;
    }
  }

  const days = daysBetweenInclusive(from, to);
  const start = zonedMidnight(from, zone);
  const end = zonedMidnight(addDays(to, 1), zone);

  const previousTo = addDays(from, -1);
  const previousFrom = addDays(previousTo, -(days - 1));
  const previousStart = zonedMidnight(previousFrom, zone);
  let previousEnd = zonedMidnight(from, zone);
  if (end.getTime() > now.getTime()) {
    const elapsed = Math.max(0, now.getTime() - start.getTime());
    previousEnd = new Date(Math.min(previousEnd.getTime(), previousStart.getTime() + elapsed));
  }

  return {
    preset: query.range,
    timeZone: zone,
    from,
    to,
    days,
    start: start.toISOString(),
    end: end.toISOString(),
    previousStart: previousStart.toISOString(),
    previousEnd: previousEnd.toISOString(),
    bucket: days <= 2 ? 'hour' : days <= 92 ? 'day' : 'week',
  };
}

// --- formulas ---------------------------------------------------------------

/**
 * numerator / denominator as a fraction in [0, 1], or null when the
 * denominator is empty. Null renders as "—": a rate over nothing is not 0%.
 */
export function ratio(numerator: number, denominator: number): number | null {
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator <= 0) return null;
  return Math.min(1, Math.max(0, numerator / denominator));
}

/**
 * The smallest previous-period count a percentage is shown against. Below
 * it, "+7050%" (2 messages became 143) is arithmetically true and useless,
 * so the card shows the previous value instead of a percentage.
 */
export const MIN_COMPARISON_BASELINE = 10;

/**
 * The fewest first responses each period needs before two averages are
 * compared — one slow reply is not a trend.
 */
export const MIN_COMPARISON_SAMPLES = 5;

/**
 * Relative change against the previous period, as a fraction (0.12 = +12%).
 * Null when there is nothing meaningful to compare against: no previous
 * value, or a previous value below `minBaseline` (any change from 0 is
 * "infinite", and a change from a handful is noise).
 */
export function percentChange(current: number | null, previous: number | null, minBaseline = 1): number | null {
  if (current === null || previous === null) return null;
  if (!Number.isFinite(current) || !Number.isFinite(previous) || previous <= 0 || previous < minBaseline) return null;
  return (current - previous) / previous;
}

export interface ComparedMetric {
  value: number | null;
  previous: number | null;
  change: number | null;
}

export function compared(value: number | null, previous: number | null, minBaseline = MIN_COMPARISON_BASELINE): ComparedMetric {
  return { value, previous, change: percentChange(value, previous, minBaseline) };
}

/**
 * Outbound delivery figures.
 *
 * - attempted  = outbound messages that left "pending": accepted by Meta
 *                (sent/delivered/read) or rejected (failed). In-flight sends
 *                are excluded until they resolve, so they never drag a rate.
 * - delivery   = delivered / attempted
 * - read       = read / delivered — read receipts are a lower bound, since
 *                recipients can switch them off
 * - failure    = failed / attempted
 *
 * A read message counts as delivered even if its delivery callback never
 * arrived: WhatsApp cannot show a message that was not delivered.
 */
export interface DeliveryCounts {
  attempted: number;
  delivered: number;
  read: number;
  failed: number;
}

export interface DeliveryRates {
  deliveryRate: number | null;
  readRate: number | null;
  failureRate: number | null;
}

export function deliveryRates(counts: DeliveryCounts): DeliveryRates {
  return {
    deliveryRate: ratio(counts.delivered, counts.attempted),
    readRate: ratio(counts.read, counts.delivered),
    failureRate: ratio(counts.failed, counts.attempted),
  };
}

// --- message source attribution ---------------------------------------------

/**
 * Where an outbound message came from. Mirrors the `MessageSource` column
 * on messages, which every send path writes at creation.
 *
 * Messages created before that column existed have no stored source. For
 * those rows only, the origin is proven from durable links — never from text:
 *
 * - CAMPAIGN     a campaign recipient row holds its Meta message id
 * - AI_AGENT     an AI generation recorded it as the reply it sent
 * - AUTOMATION   a Send Text / Send Template step recorded its id
 * - PUBLIC_API   sent with an Idempotency-Key the public API recorded
 * - HUMAN_INBOX  a signed-in teammate sent it (reply, media or template)
 * - OTHER        none of the above can be proven: older public API sends
 *                without an Idempotency-Key, older AI handover notices
 *
 * SYSTEM (platform notices, e.g. the AI handover message) can only come from
 * the stored column. A template is message content, not an origin, so there
 * is deliberately no template source — see template analytics instead.
 */
export const MESSAGE_SOURCES = [
  'HUMAN_INBOX',
  'AI_AGENT',
  'AUTOMATION',
  'CAMPAIGN',
  'PUBLIC_API',
  'SYSTEM',
  'OTHER',
] as const;
export type MessageSource = (typeof MESSAGE_SOURCES)[number];

export const MESSAGE_SOURCE_LABELS: Record<MessageSource, string> = {
  HUMAN_INBOX: 'Teammates',
  AI_AGENT: 'AI Agent',
  AUTOMATION: 'Automation',
  CAMPAIGN: 'Campaign',
  PUBLIC_API: 'Public API',
  SYSTEM: 'System notices',
  OTHER: 'Other / unattributed',
};

// --- response time ----------------------------------------------------------

export const RESPONSE_TIME_BUCKETS = [
  { key: 'under_1m', label: '< 1 min', maxMs: 60_000 },
  { key: '1_5m', label: '1–5 min', maxMs: 5 * 60_000 },
  { key: '5_15m', label: '5–15 min', maxMs: 15 * 60_000 },
  { key: '15_60m', label: '15–60 min', maxMs: 60 * 60_000 },
  { key: 'over_60m', label: '> 60 min', maxMs: null },
] as const;
export type ResponseTimeBucketKey = (typeof RESPONSE_TIME_BUCKETS)[number]['key'];

export function responseTimeBucket(ms: number): ResponseTimeBucketKey {
  for (const bucket of RESPONSE_TIME_BUCKETS) {
    if (bucket.maxMs !== null && ms < bucket.maxMs) return bucket.key;
  }
  return 'over_60m';
}

// --- CSV --------------------------------------------------------------------

/**
 * One CSV cell. Values a spreadsheet would evaluate as a formula (leading
 * =, +, -, @, tab or carriage return) are prefixed with a single quote, and
 * anything containing a delimiter, quote or newline is quoted. Plain
 * numbers are left alone so negative values stay numeric.
 */
export function csvCell(value: string | number | boolean | null | undefined): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  let text = value;
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  if (/[",\r\n]/.test(text)) text = `"${text.replace(/"/g, '""')}"`;
  return text;
}

export function toCsv(header: readonly string[], rows: ReadonlyArray<ReadonlyArray<string | number | boolean | null | undefined>>): string {
  const lines = [header.map((cell) => csvCell(cell)).join(',')];
  for (const row of rows) lines.push(row.map((cell) => csvCell(cell)).join(','));
  return `${lines.join('\r\n')}\r\n`;
}

// --- response shapes ----------------------------------------------------------

export interface AnalyticsPage<Row> {
  range: AnalyticsRange;
  rows: Row[];
  page: number;
  pageSize: number;
  total: number;
}

export interface TrendPoint {
  /** Bucket start in the workspace zone: `YYYY-MM-DD` or `YYYY-MM-DDTHH:00`. */
  bucket: string;
}

export interface OverviewAnalytics {
  range: AnalyticsRange;
  kpis: {
    inbound: ComparedMetric;
    outbound: ComparedMetric;
    delivered: ComparedMetric;
    read: ComparedMetric;
    failed: ComparedMetric;
    newContacts: ComparedMetric;
    /** Conversations with at least one message in the period. */
    conversations: ComparedMetric;
    avgFirstResponseMs: ComparedMetric;
  };
  secondary: {
    humanReplies: number;
    aiReplies: number;
    automationSends: number;
    campaignSends: number;
  };
}

export interface MessageTrendPoint extends TrendPoint {
  inbound: number;
  outbound: number;
  delivered: number;
  read: number;
  failed: number;
}

export interface MessageSourceRow {
  source: MessageSource;
  outbound: number;
  /**
   * How many of `outbound` carry a stored source. The rest were attributed
   * from relationships because they predate the column.
   */
  recorded: number;
  delivered: number;
  read: number;
  failed: number;
}

export interface MessageAnalytics {
  range: AnalyticsRange;
  totals: {
    inbound: number;
    outbound: number;
    /** Still waiting on Meta's answer — excluded from every rate. */
    pending: number;
    /** Accepted by Meta: sent, delivered or read. */
    sent: number;
    attempted: number;
    delivered: number;
    read: number;
    failed: number;
  };
  rates: DeliveryRates;
  trend: MessageTrendPoint[];
  sources: MessageSourceRow[];
}

export interface ResponseTimeDistributionRow {
  key: ResponseTimeBucketKey;
  label: string;
  count: number;
}

export interface InboxAnalytics {
  range: AnalyticsRange;
  summary: {
    /** Conversations a teammate replied to in the period. */
    conversationsHandled: number;
    humanReplies: number;
    /** Conversations whose first-ever human answer happened in the period. */
    firstResponses: number;
    avgFirstResponseMs: number | null;
    medianFirstResponseMs: number | null;
    /** Every human reply that answered a waiting customer message. */
    responses: number;
    avgResponseMs: number | null;
    medianResponseMs: number | null;
    /** Conversations moved to Resolved in the period (from the audit trail). */
    resolved: number;
    /** Customer wrote in the period and no teammate has answered since. */
    awaitingHumanReply: number;
  };
  /** Right now, not in the period: the queue as it stands. Archived excluded. */
  current: {
    open: number;
    pending: number;
    resolved: number;
    closed: number;
    assigned: number;
    unassigned: number;
  };
  distribution: ResponseTimeDistributionRow[];
}

export interface AgentAnalyticsRow {
  userId: string;
  name: string;
  role: string;
  membershipStatus: string;
  /** Currently assigned, not archived, not resolved/closed. */
  assignedOpen: number;
  humanReplies: number;
  conversationsHandled: number;
  resolved: number;
  firstResponses: number;
  avgFirstResponseMs: number | null;
  medianFirstResponseMs: number | null;
}

export interface AiOutcomeRow {
  status: 'REPLIED' | 'HANDOVER' | 'NO_REPLY' | 'FAILED' | 'SKIPPED' | 'PENDING';
  count: number;
}

export interface AiProviderRow {
  provider: string;
  model: string;
  generations: number;
  failed: number;
  avgLatencyMs: number | null;
  totalTokens: number;
}

export interface AiAnalytics {
  range: AnalyticsRange;
  agentConfigured: boolean;
  totals: {
    generations: number;
    replied: number;
    handover: number;
    noReply: number;
    failed: number;
    skipped: number;
    pending: number;
    /** Generations whose reply actually reached WhatsApp as a message. */
    repliesSent: number;
    /** Failed generations whose normalised code names the provider. */
    providerFailures: number;
    avgLatencyMs: number | null;
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
  };
  outcomes: AiOutcomeRow[];
  providers: AiProviderRow[];
  /** Normalised failure codes only — never a provider payload. */
  errors: Array<{ errorCode: string; count: number }>;
  /** Null: generations do not record knowledge retrieval (see limitations). */
  knowledgeHits: null;
}

export interface AutomationTrendPoint extends TrendPoint {
  completed: number;
  failed: number;
}

export interface AutomationAnalytics {
  range: AnalyticsRange;
  totals: {
    runs: number;
    completed: number;
    failed: number;
    cancelled: number;
    running: number;
    waiting: number;
    /** completed / (completed + failed + cancelled). */
    completionRate: number | null;
    avgDurationMs: number | null;
    stepsExecuted: number;
    activeAutomations: number;
  };
  trend: AutomationTrendPoint[];
}

export interface AutomationAnalyticsRow {
  automationId: string;
  name: string;
  status: string;
  runs: number;
  completed: number;
  failed: number;
  completionRate: number | null;
  avgDurationMs: number | null;
  lastRunAt: string | null;
}

export interface AutomationFailureRow {
  runId: string;
  automationId: string;
  automationName: string;
  failedAt: string;
  nodeType: string | null;
  errorCode: string | null;
  /** The run's stored, customer-safe message — never a token or stack. */
  errorSummary: string | null;
}

export interface CampaignAnalytics {
  range: AnalyticsRange;
  totals: {
    launched: number;
    recipients: number;
    /** Recipients still queued or being sent. */
    pending: number;
    sent: number;
    attempted: number;
    delivered: number;
    read: number;
    failed: number;
  };
  rates: DeliveryRates;
}

export interface CampaignAnalyticsRow extends DeliveryRates {
  campaignId: string;
  name: string;
  status: string;
  createdAt: string;
  startedAt: string | null;
  recipients: number;
  sent: number;
  delivered: number;
  read: number;
  failed: number;
  pending: number;
}

export interface TemplateAnalyticsRow extends DeliveryRates {
  templateId: string;
  name: string;
  language: string;
  sends: number;
  delivered: number;
  read: number;
  failed: number;
}

export interface ContactGrowthPoint extends TrendPoint {
  newContacts: number;
}

export interface AudienceAnalytics {
  range: AnalyticsRange;
  totals: {
    contacts: number;
    newContacts: number;
    /** Contacts with any message, either direction, in the period. */
    active: number;
    withInbound: number;
    withOutbound: number;
  };
  growth: ContactGrowthPoint[];
  topTags: Array<{ tagId: string; name: string; color: string; contacts: number }>;
}

export interface QuotaAnalytics {
  usage: OutboundMessageUsage;
  /** used / limit, null when unlimited. */
  percentUsed: number | null;
  /** The UTC calendar month the quota counts. */
  periodStart: string;
  periodEnd: string;
  /**
   * Outbound message rows created this quota month, by UTC day. These are
   * message *events*, not quota units: `usage.used` is the reservation
   * ledger, which also counts campaign recipients reserved at launch but not
   * yet sent, and sends Meta rejected before a message row was written. The
   * two are expected to differ; neither is a second counter.
   */
  daily: Array<{ date: string; outbound: number }>;
  sources: Array<{ source: MessageSource; outbound: number }>;
  outboundEvents: number;
}
