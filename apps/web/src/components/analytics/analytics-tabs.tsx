'use client';

import * as React from 'react';
import Link from 'next/link';
import {
  ArrowDownLeft,
  ArrowUpRight,
  CheckCheck,
  Clock,
  Eye,
  MessageCircle,
  TriangleAlert,
  UserPlus,
} from 'lucide-react';
import { Skeleton } from '@cloudvision/ui';
import {
  MESSAGE_SOURCE_LABELS,
  type AgentAnalyticsRow,
  type AiAnalytics,
  type AnalyticsPage,
  type AnalyticsRange,
  type AudienceAnalytics,
  type AutomationAnalytics,
  type AutomationAnalyticsRow,
  type AutomationFailureRow,
  type CampaignAnalytics,
  type CampaignAnalyticsRow,
  type InboxAnalytics,
  type MessageAnalytics,
  type OverviewAnalytics,
  type QuotaAnalytics,
  type TemplateAnalyticsRow,
} from '@cloudvision/shared/analytics';
import { AI_ERROR_MESSAGES, type AiErrorCode } from '@cloudvision/shared/ai-agent';
import { BarList, CHART_COLORS, ColumnChart, TrendChart } from './charts';
import {
  EMPTY,
  formatCount,
  formatDateTime,
  formatDuration,
  formatRate,
  humanize,
} from './format';
import { KpiCard, KpiSkeleton, Loaded, Note, PagedTable, SectionCard, Stat, type Column } from './primitives';
import { rangeQuery, useAnalytics, type AnalyticsState, type RangeParams } from './use-analytics';

export interface TabProps {
  range: RangeParams;
  reloadKey: number;
  onResolved: (range: AnalyticsRange) => void;
}

const count = (value: number | null) => formatCount(value);
const duration = (value: number | null) => formatDuration(value);

function useResolved(state: AnalyticsState<{ range: AnalyticsRange }>, onResolved: (range: AnalyticsRange) => void) {
  const range = state.data?.range;
  React.useEffect(() => {
    if (range) onResolved(range);
  }, [range, onResolved]);
}

function usePaged<Row>(path: string, range: RangeParams, reloadKey: number, pageSize = 10) {
  const [page, setPage] = React.useState(1);
  const base = rangeQuery(range);
  React.useEffect(() => setPage(1), [base]);
  const state = useAnalytics<AnalyticsPage<Row>>(path, rangeQuery(range, { page, pageSize }), reloadKey);
  return { state, page, setPage };
}

function Grid({ children, className = '' }: { children: React.ReactNode; className?: string }) {
  return <div className={`grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-4 ${className}`}>{children}</div>;
}

function RateTile({ label, value, definition }: { label: string; value: number | null; definition: string }) {
  return (
    <div className="rounded-lg border border-border bg-card p-3">
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className="text-xl font-semibold tabular-nums text-foreground">{formatRate(value)}</p>
      <p className="mt-1 text-[11px] leading-snug text-muted-foreground">{definition}</p>
    </div>
  );
}

// --- Overview ---------------------------------------------------------------------

export function OverviewTab({ range, reloadKey, onResolved }: TabProps) {
  const query = rangeQuery(range);
  const overview = useAnalytics<OverviewAnalytics>('overview', query, reloadKey);
  const audience = useAnalytics<AudienceAnalytics>('audience', query, reloadKey);
  const quota = useAnalytics<QuotaAnalytics>('quota', '', reloadKey);
  useResolved(overview, onResolved);

  return (
    <div className="space-y-6">
      {overview.error ? (
        <Loaded state={overview}>{() => null}</Loaded>
      ) : (
        <Grid>
          {overview.data ? (
            <>
              <KpiCard icon={ArrowDownLeft} label="Inbound messages" metric={overview.data.kpis.inbound} format={count} />
              <KpiCard icon={ArrowUpRight} label="Outbound messages" metric={overview.data.kpis.outbound} format={count} />
              <KpiCard icon={CheckCheck} label="Delivered" metric={overview.data.kpis.delivered} format={count} />
              <KpiCard icon={Eye} label="Read" metric={overview.data.kpis.read} format={count} />
              <KpiCard icon={TriangleAlert} label="Failed" metric={overview.data.kpis.failed} format={count} />
              <KpiCard icon={UserPlus} label="New contacts" metric={overview.data.kpis.newContacts} format={count} />
              <KpiCard
                icon={MessageCircle}
                label="Conversations"
                metric={overview.data.kpis.conversations}
                format={count}
                hint="Conversations with at least one message in the period."
              />
              <KpiCard
                icon={Clock}
                label="Avg first response"
                metric={overview.data.kpis.avgFirstResponseMs}
                format={duration}
                hint="Time from a customer's message to a teammate's first reply. AI, automation and campaign sends are not counted."
              />
            </>
          ) : (
            <KpiSkeleton count={8} />
          )}
        </Grid>
      )}

      <div className="grid gap-4 xl:grid-cols-3">
        <SectionCard title="Who sent outbound messages" description="Outbound messages in the period, by sender." className="xl:col-span-1">
          <Loaded state={overview} skeleton={<Skeleton className="h-24 w-full" />}>
            {(data) => (
              <BarList
                label="Outbound messages by sender"
                rows={[
                  { key: 'human', label: 'Human replies', value: data.secondary.humanReplies },
                  { key: 'ai', label: 'AI replies', value: data.secondary.aiReplies },
                  { key: 'automation', label: 'Automation sends', value: data.secondary.automationSends },
                  { key: 'campaign', label: 'Campaign sends', value: data.secondary.campaignSends },
                ].map((row) => ({ ...row, color: CHART_COLORS.secondary }))}
                emptyMessage="No outbound messages in this period."
              />
            )}
          </Loaded>
        </SectionCard>
        <QuotaCard state={quota} className="xl:col-span-2" />
      </div>

      <div className="grid gap-4 xl:grid-cols-3">
        <SectionCard title="Audience growth" description="New contacts added over time." className="xl:col-span-2">
          <Loaded state={audience}>
            {(data) => (
              <div className="space-y-4">
                <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
                  <Stat label="Total contacts" value={formatCount(data.totals.contacts)} />
                  <Stat label="New in period" value={formatCount(data.totals.newContacts)} />
                  <Stat label="Active in period" value={formatCount(data.totals.active)} hint="Contacts with any message, either direction." />
                  <Stat label="Wrote to you" value={formatCount(data.totals.withInbound)} hint="Contacts who sent at least one message." />
                </div>
                <ColumnChart
                  label="New contacts over time"
                  data={data.growth}
                  series={[{ key: 'newContacts', label: 'New contacts', color: CHART_COLORS.primary }]}
                  bucket={data.range.bucket}
                  height={200}
                  emptyMessage="No new contacts in this period."
                />
              </div>
            )}
          </Loaded>
        </SectionCard>
        <SectionCard title="Top tags" description="CRM tags by number of contacts.">
          <Loaded state={audience}>
            {(data) => (
              <BarList
                label="Top tags"
                rows={data.topTags.map((tag) => ({ key: tag.tagId, label: tag.name, value: tag.contacts }))}
                emptyMessage="No tags yet. Tag contacts from the Inbox CRM panel."
              />
            )}
          </Loaded>
        </SectionCard>
      </div>
    </div>
  );
}

function QuotaCard({ state, className }: { state: AnalyticsState<QuotaAnalytics>; className?: string }) {
  return (
    <SectionCard title="Monthly outbound allowance" description="This billing month (UTC). Resets automatically." className={className}>
      <Loaded state={state}>
        {(data) => {
          const pct = data.percentUsed === null ? null : Math.min(1, data.percentUsed);
          return (
            <div className="space-y-4">
              <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
                <Stat label="Used" value={formatCount(data.usage.used)} />
                <Stat label="Limit" value={data.usage.limit === null ? 'Unlimited' : formatCount(data.usage.limit)} />
                <Stat label="Remaining" value={data.usage.remaining === null ? 'Unlimited' : formatCount(data.usage.remaining)} />
                <Stat label="Resets" value={new Date(data.usage.resetAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' })} />
              </div>
              {pct !== null ? (
                <div>
                  <div className="mb-1 flex justify-between text-xs text-muted-foreground">
                    <span>{formatRate(data.percentUsed)} used</span>
                    <span>
                      Plan {formatCount(data.usage.planLimit)}
                      {data.usage.additionalAllowance > 0 ? ` + ${formatCount(data.usage.additionalAllowance)} allowance` : ''}
                    </span>
                  </div>
                  <div
                    className="h-2 w-full rounded-full bg-muted"
                    role="progressbar"
                    aria-valuenow={Math.round(pct * 100)}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-label="Allowance used"
                  >
                    <div
                      className={`h-2 rounded-full ${pct >= 0.9 ? 'bg-amber-500' : 'bg-emerald-600'}`}
                      style={{ width: `${Math.max(pct > 0 ? 1 : 0, pct * 100)}%` }}
                    />
                  </div>
                </div>
              ) : null}
              <ColumnChart
                label="Outbound messages per day this month"
                data={data.daily.map((d) => ({ bucket: d.date, outbound: d.outbound }))}
                series={[{ key: 'outbound', label: 'Outbound messages', color: CHART_COLORS.secondary }]}
                bucket="day"
                height={140}
                emptyMessage="No outbound messages yet this month."
              />
              <Note>
                “Used” is the allowance ledger: it counts every send admitted, including campaign recipients reserved at launch
                and sends WhatsApp later rejected. The daily bars count outbound message records ({formatCount(data.outboundEvents)}{' '}
                this month), so the two can differ.
              </Note>
            </div>
          );
        }}
      </Loaded>
    </SectionCard>
  );
}

// --- Messages -----------------------------------------------------------------------

export function MessagesTab({ range, reloadKey, onResolved }: TabProps) {
  const state = useAnalytics<MessageAnalytics>('messages', rangeQuery(range), reloadKey);
  useResolved(state, onResolved);
  return (
    <Loaded state={state} skeleton={<Skeleton className="h-96 w-full" />}>
      {(data) => {
        const { totals } = data;
        const empty = totals.inbound + totals.outbound === 0;
        return (
          <div className="space-y-6">
            <SectionCard title="Messages" description="Every WhatsApp message in the period.">
              <div className="grid grid-cols-2 gap-4 sm:grid-cols-4 lg:grid-cols-7">
                <Stat label="Inbound" value={formatCount(totals.inbound)} />
                <Stat label="Outbound" value={formatCount(totals.outbound)} />
                <Stat label="Sent" value={formatCount(totals.sent)} hint="Accepted by WhatsApp (sent, delivered or read)." />
                <Stat label="Delivered" value={formatCount(totals.delivered)} />
                <Stat label="Read" value={formatCount(totals.read)} />
                <Stat label="Failed" value={formatCount(totals.failed)} />
                <Stat label="Pending" value={formatCount(totals.pending)} hint="Waiting for WhatsApp's answer; excluded from every rate." />
              </div>
            </SectionCard>

            <div className="grid gap-3 sm:grid-cols-3">
              <RateTile label="Delivery rate" value={data.rates.deliveryRate} definition={`Delivered ÷ attempted (${formatCount(totals.attempted)} sent or failed).`} />
              <RateTile label="Read rate" value={data.rates.readRate} definition="Read ÷ delivered. A lower bound: customers can turn read receipts off." />
              <RateTile label="Failure rate" value={data.rates.failureRate} definition="Failed ÷ attempted. Pending sends are not counted yet." />
            </div>

            <SectionCard title="Messages over time" description={`Per ${data.range.bucket}, ${data.range.timeZone}.`}>
              <TrendChart
                label="Inbound and outbound messages over time"
                data={data.trend}
                series={[
                  { key: 'inbound', label: 'Inbound', color: CHART_COLORS.primary },
                  { key: 'outbound', label: 'Outbound', color: CHART_COLORS.secondary },
                ]}
                bucket={data.range.bucket}
                emptyMessage="No message activity in this period."
              />
            </SectionCard>

            <SectionCard
              title="Outbound by source"
              description="Recorded by each send path; older messages are attributed from stored links. Never guessed from text."
            >
              {empty ? (
                <p className="text-sm text-muted-foreground">No message activity in this period.</p>
              ) : (
                <div className="space-y-4">
                  <BarList
                    label="Outbound messages by source"
                    rows={data.sources
                      .filter((row) => row.outbound > 0 || row.source !== 'OTHER')
                      .map((row) => ({
                        key: row.source,
                        label: MESSAGE_SOURCE_LABELS[row.source],
                        value: row.outbound,
                        detail: row.failed > 0 ? `${formatCount(row.failed)} failed` : undefined,
                        color: row.source === 'OTHER' ? CHART_COLORS.muted : CHART_COLORS.secondary,
                      }))}
                  />
                  <Note>
                    {formatCount(data.sources.reduce((sum, row) => sum + row.recorded, 0))} of{' '}
                    {formatCount(data.sources.reduce((sum, row) => sum + row.outbound, 0))} outbound messages carry a recorded
                    source. Older messages predate source tracking and are attributed from stored links; any that cannot
                    be proven are “Other / unattributed”. Nothing is guessed from message text.
                  </Note>
                </div>
              )}
            </SectionCard>
          </div>
        );
      }}
    </Loaded>
  );
}

// --- Inbox --------------------------------------------------------------------------

export function InboxTab({ range, reloadKey, onResolved }: TabProps) {
  const state = useAnalytics<InboxAnalytics>('inbox', rangeQuery(range), reloadKey);
  const agents = usePaged<AgentAnalyticsRow>('inbox/agents', range, reloadKey);
  useResolved(state, onResolved);

  const columns: Array<Column<AgentAnalyticsRow>> = [
    {
      key: 'name',
      header: 'Agent',
      className: 'min-w-[170px]',
      render: (row) => (
        <div className="min-w-0">
          <p className="font-medium text-foreground">{row.name}</p>
          <p className="text-xs text-muted-foreground">
            {humanize(row.role)}
            {row.membershipStatus !== 'ACTIVE' ? ` · ${humanize(row.membershipStatus)}` : ''}
          </p>
        </div>
      ),
    },
    { key: 'assigned', header: 'Assigned now', align: 'right', render: (row) => formatCount(row.assignedOpen) },
    { key: 'replies', header: 'Human replies', align: 'right', render: (row) => formatCount(row.humanReplies) },
    { key: 'handled', header: 'Conversations', align: 'right', render: (row) => formatCount(row.conversationsHandled) },
    { key: 'resolved', header: 'Resolved', align: 'right', render: (row) => formatCount(row.resolved) },
    { key: 'avg', header: 'Avg first response', align: 'right', render: (row) => formatDuration(row.avgFirstResponseMs) },
    { key: 'median', header: 'Median first response', align: 'right', render: (row) => formatDuration(row.medianFirstResponseMs) },
  ];

  return (
    <div className="space-y-6">
      <Loaded state={state} skeleton={<Skeleton className="h-64 w-full" />}>
        {(data) => (
          <div className="space-y-6">
            <div className="grid gap-4 xl:grid-cols-3">
              <SectionCard title="Human responses" description="Teammates only: AI, automation, campaign and system sends never count." className="xl:col-span-2">
                <div className="grid grid-cols-2 gap-4 sm:grid-cols-3">
                  <Stat label="Avg first response" value={formatDuration(data.summary.avgFirstResponseMs)} />
                  <Stat label="Median first response" value={formatDuration(data.summary.medianFirstResponseMs)} />
                  <Stat label="First responses" value={formatCount(data.summary.firstResponses)} hint="Conversations whose first-ever human answer came in this period." />
                  <Stat label="Avg response (all)" value={formatDuration(data.summary.avgResponseMs)} hint="Every human reply that answered a waiting customer message." />
                  <Stat label="Human replies" value={formatCount(data.summary.humanReplies)} />
                  <Stat label="Conversations handled" value={formatCount(data.summary.conversationsHandled)} />
                </div>
              </SectionCard>
              <SectionCard title="Queue right now" description="Current state, not limited to the period. Archived excluded.">
                <div className="grid grid-cols-2 gap-4">
                  <Stat label="Open" value={formatCount(data.current.open)} />
                  <Stat label="Pending" value={formatCount(data.current.pending)} />
                  <Stat label="Resolved" value={formatCount(data.current.resolved)} />
                  <Stat label="Unassigned" value={formatCount(data.current.unassigned)} hint="Open or pending with no owner." />
                </div>
              </SectionCard>
            </div>
            <div className="grid gap-4 xl:grid-cols-3">
              <SectionCard title="First response time" description="Conversations answered for the first time in this period." className="xl:col-span-2">
                <ColumnChart
                  label="First response time distribution"
                  data={data.distribution.map((row) => ({ bucket: row.label, conversations: row.count }))}
                  series={[{ key: 'conversations', label: 'Conversations', color: CHART_COLORS.primary }]}
                  bucket="category"
                  height={200}
                  emptyMessage="No first responses in this period."
                />
              </SectionCard>
              <SectionCard title="In the period">
                <div className="grid grid-cols-2 gap-4">
                  <Stat label="Resolved" value={formatCount(data.summary.resolved)} hint="Moved to Resolved in the period (audit trail)." />
                  <Stat label="Awaiting a human" value={formatCount(data.summary.awaitingHumanReply)} hint="Customer wrote in the period and no teammate has replied since." />
                </div>
                <div className="mt-4">
                  <Note>Unanswered conversations are never counted as a zero-second response.</Note>
                </div>
              </SectionCard>
            </div>
          </div>
        )}
      </Loaded>

      <SectionCard title="Agents" description="Neutral per-person figures for the period. No scores or rankings.">
        <PagedTable
          label="Agent figures"
          state={agents.state}
          columns={columns}
          rowKey={(row) => row.userId}
          page={agents.page}
          onPage={agents.setPage}
          emptyMessage="No teammates in this workspace yet."
        />
      </SectionCard>
    </div>
  );
}

// --- AI ----------------------------------------------------------------------------

export function AiTab({ range, reloadKey, onResolved }: TabProps) {
  const state = useAnalytics<AiAnalytics>('ai', rangeQuery(range), reloadKey);
  useResolved(state, onResolved);
  return (
    <Loaded state={state} skeleton={<Skeleton className="h-80 w-full" />}>
      {(data) => {
        if (data.totals.generations === 0) {
          return (
            <SectionCard title="AI Agent" description={data.agentConfigured ? undefined : 'No AI agent is set up for this workspace.'}>
              <p className="py-6 text-center text-sm text-muted-foreground">
                No AI usage in this period.{' '}
                <Link href="/ai-agent" className="font-medium text-emerald-700 hover:text-emerald-800">
                  {data.agentConfigured ? 'Open AI Agent' : 'Set up the AI Agent'}
                </Link>
              </p>
            </SectionCard>
          );
        }
        const t = data.totals;
        return (
          <div className="space-y-6">
            <Grid>
              <KpiCard icon={MessageCircle} label="Generations" value={formatCount(t.generations)} format={count} hint="Times the agent was asked to answer." />
              <KpiCard icon={ArrowUpRight} label="Replies sent" value={formatCount(t.repliesSent)} format={count} hint="Replies that reached WhatsApp as a message." />
              <KpiCard icon={Clock} label="Avg latency" value={formatDuration(t.avgLatencyMs)} format={duration} hint="Provider response time." />
              <KpiCard icon={TriangleAlert} label="Provider failures" value={formatCount(t.providerFailures)} format={count} hint="Timeouts, rate limits, unavailable or rejected keys." />
            </Grid>
            <div className="grid gap-4 lg:grid-cols-2">
              <SectionCard title="Outcomes" description="What the agent did with each message.">
                <BarList
                  label="AI outcomes"
                  rows={data.outcomes
                    .filter((row) => row.count > 0 || ['REPLIED', 'HANDOVER', 'NO_REPLY', 'FAILED'].includes(row.status))
                    .map((row) => ({
                      key: row.status,
                      label: row.status === 'NO_REPLY' ? 'No reply' : humanize(row.status),
                      value: row.count,
                      color: row.status === 'FAILED' ? CHART_COLORS.critical : row.status === 'HANDOVER' ? CHART_COLORS.tertiary : CHART_COLORS.primary,
                    }))}
                />
              </SectionCard>
              <SectionCard title="Tokens" description="Totals reported by the provider.">
                <div className="grid grid-cols-3 gap-4">
                  <Stat label="Prompt" value={formatCount(t.promptTokens)} />
                  <Stat label="Completion" value={formatCount(t.completionTokens)} />
                  <Stat label="Total" value={formatCount(t.totalTokens)} />
                </div>
                {data.errors.length > 0 ? (
                  <div className="mt-5">
                    <p className="mb-2 text-xs font-medium text-muted-foreground">Failure reasons</p>
                    <ul className="space-y-1 text-sm">
                      {data.errors.map((error) => (
                        <li key={error.errorCode} className="flex justify-between gap-3">
                          <span className="min-w-0 text-foreground" title={error.errorCode}>
                            {AI_ERROR_MESSAGES[error.errorCode as AiErrorCode] ?? error.errorCode}
                          </span>
                          <span className="tabular-nums text-muted-foreground">{formatCount(error.count)}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}
              </SectionCard>
            </div>
            <SectionCard title="Providers and models">
              <div className="-mx-4 overflow-x-auto sm:mx-0">
                <table className="w-full min-w-[560px] text-sm">
                  <thead>
                    <tr className="border-b border-border text-xs text-muted-foreground">
                      <th scope="col" className="px-4 py-2 text-left font-medium">Provider</th>
                      <th scope="col" className="px-4 py-2 text-left font-medium">Model</th>
                      <th scope="col" className="px-4 py-2 text-right font-medium">Generations</th>
                      <th scope="col" className="px-4 py-2 text-right font-medium">Failed</th>
                      <th scope="col" className="px-4 py-2 text-right font-medium">Avg latency</th>
                      <th scope="col" className="px-4 py-2 text-right font-medium">Tokens</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.providers.map((row) => (
                      <tr key={`${row.provider}-${row.model}`} className="border-b border-border/60 last:border-0">
                        <td className="px-4 py-2.5">{PROVIDER_LABELS[row.provider] ?? row.provider}</td>
                        <td className="px-4 py-2.5 font-mono text-xs">{row.model}</td>
                        <td className="px-4 py-2.5 text-right tabular-nums">{formatCount(row.generations)}</td>
                        <td className="px-4 py-2.5 text-right tabular-nums">{formatCount(row.failed)}</td>
                        <td className="px-4 py-2.5 text-right tabular-nums">{formatDuration(row.avgLatencyMs)}</td>
                        <td className="px-4 py-2.5 text-right tabular-nums">{formatCount(row.totalTokens)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </SectionCard>
            <Note>
              Knowledge-hit analytics is unavailable: AI generations do not record whether knowledge was retrieved. Prompts,
              system instructions and provider keys are never shown here.
            </Note>
          </div>
        );
      }}
    </Loaded>
  );
}

const NODE_TYPE_LABELS: Record<string, string> = {
  TRIGGER_MESSAGE_RECEIVED: 'Trigger',
  CONDITION_MESSAGE_TEXT: 'Condition',
  ACTION_SEND_TEXT: 'Send text',
  ACTION_SEND_TEMPLATE: 'Send template',
  ACTION_DELAY: 'Delay',
  ACTION_WEBHOOK: 'Webhook',
  ACTION_AI_AGENT: 'AI Agent',
};

const PROVIDER_LABELS: Record<string, string> = {
  OPENAI: 'OpenAI',
  ANTHROPIC: 'Anthropic Claude',
  GEMINI: 'Google Gemini',
  OLLAMA: 'Ollama Cloud',
};

// --- Automations ----------------------------------------------------------------------

export function AutomationsTab({ range, reloadKey, onResolved }: TabProps) {
  const state = useAnalytics<AutomationAnalytics>('automations', rangeQuery(range), reloadKey);
  const list = usePaged<AutomationAnalyticsRow>('automations/list', range, reloadKey);
  const failures = usePaged<AutomationFailureRow>('automations/failures', range, reloadKey);
  useResolved(state, onResolved);

  const listColumns: Array<Column<AutomationAnalyticsRow>> = [
    {
      key: 'name',
      header: 'Automation',
      className: 'min-w-[180px]',
      render: (row) => (
        <Link href={`/automations/${row.automationId}`} className="-my-1 block py-1 font-medium text-foreground hover:text-emerald-700">
          {row.name}
        </Link>
      ),
    },
    { key: 'status', header: 'Status', render: (row) => humanize(row.status) },
    { key: 'runs', header: 'Runs', align: 'right', render: (row) => formatCount(row.runs) },
    { key: 'completed', header: 'Completed', align: 'right', render: (row) => formatCount(row.completed) },
    { key: 'failed', header: 'Failed', align: 'right', render: (row) => formatCount(row.failed) },
    { key: 'rate', header: 'Completion', align: 'right', render: (row) => formatRate(row.completionRate) },
    { key: 'duration', header: 'Avg duration', align: 'right', render: (row) => formatDuration(row.avgDurationMs) },
    { key: 'last', header: 'Last run', align: 'right', render: (row) => formatDateTime(row.lastRunAt) },
  ];
  const failureColumns: Array<Column<AutomationFailureRow>> = [
    {
      key: 'automation',
      header: 'Automation',
      className: 'min-w-[160px]',
      render: (row) => (
        <Link href={`/automations/${row.automationId}`} className="-my-1 block py-1 font-medium text-foreground hover:text-emerald-700">
          {row.automationName}
        </Link>
      ),
    },
    { key: 'when', header: 'When', render: (row) => <span className="whitespace-nowrap">{formatDateTime(row.failedAt)}</span> },
    { key: 'node', header: 'Step', render: (row) => (row.nodeType ? (NODE_TYPE_LABELS[row.nodeType] ?? humanize(row.nodeType)) : EMPTY) },
    { key: 'code', header: 'Error', render: (row) => <span className="font-mono text-xs">{row.errorCode ?? EMPTY}</span> },
    { key: 'summary', header: 'Details', className: 'min-w-[220px] text-muted-foreground', render: (row) => row.errorSummary ?? EMPTY },
  ];

  return (
    <div className="space-y-6">
      <Loaded state={state} skeleton={<Skeleton className="h-64 w-full" />}>
        {(data) => (
          <div className="grid gap-4 xl:grid-cols-3">
            <SectionCard title="Runs" description={`${formatCount(data.totals.activeAutomations)} active ${data.totals.activeAutomations === 1 ? 'automation' : 'automations'}. Drafts never count as usage.`}>
              <div className="grid grid-cols-2 gap-4">
                <Stat label="Runs started" value={formatCount(data.totals.runs)} />
                <Stat label="Completion rate" value={formatRate(data.totals.completionRate)} hint="Completed ÷ finished (completed + failed + cancelled)." />
                <Stat label="Completed" value={formatCount(data.totals.completed)} />
                <Stat label="Failed" value={formatCount(data.totals.failed)} />
                <Stat label="Cancelled" value={formatCount(data.totals.cancelled)} />
                <Stat label="Waiting / running" value={formatCount(data.totals.waiting + data.totals.running)} />
                <Stat label="Avg duration" value={formatDuration(data.totals.avgDurationMs)} hint="Completed runs only." />
                <Stat label="Steps executed" value={formatCount(data.totals.stepsExecuted)} />
              </div>
            </SectionCard>
            <SectionCard title="Completed vs failed" description="Runs by the day they started." className="xl:col-span-2">
              <ColumnChart
                label="Completed and failed automation runs"
                data={data.trend}
                series={[
                  { key: 'completed', label: 'Completed', color: CHART_COLORS.primary },
                  { key: 'failed', label: 'Failed', color: CHART_COLORS.critical },
                ]}
                bucket={data.range.bucket}
                emptyMessage="No automation runs in this period."
              />
            </SectionCard>
          </div>
        )}
      </Loaded>
      <SectionCard title="Automations">
        <PagedTable
          label="Automation figures"
          state={list.state}
          columns={listColumns}
          rowKey={(row) => row.automationId}
          page={list.page}
          onPage={list.setPage}
          emptyMessage="No automation runs yet."
        />
      </SectionCard>
      <SectionCard title="Failures" description="Failed runs that started in the period, newest first.">
        <PagedTable
          label="Automation failures"
          state={failures.state}
          columns={failureColumns}
          rowKey={(row) => row.runId}
          page={failures.page}
          onPage={failures.setPage}
          emptyMessage="No failed runs in this period."
        />
      </SectionCard>
    </div>
  );
}

// --- Campaigns ------------------------------------------------------------------------

export function CampaignsTab({ range, reloadKey, onResolved }: TabProps) {
  const state = useAnalytics<CampaignAnalytics>('campaigns', rangeQuery(range), reloadKey);
  const list = usePaged<CampaignAnalyticsRow>('campaigns/list', range, reloadKey);
  const templates = usePaged<TemplateAnalyticsRow>('templates', range, reloadKey);
  useResolved(state, onResolved);

  const columns: Array<Column<CampaignAnalyticsRow>> = [
    {
      key: 'name',
      header: 'Campaign',
      className: 'min-w-[220px]',
      render: (row) => (
        <div>
          <Link href={`/campaigns/${row.campaignId}`} className="-my-1 block py-1 font-medium text-foreground hover:text-emerald-700">
            {row.name}
          </Link>
          <p className="text-xs text-muted-foreground">
            {humanize(row.status)} · launched {formatDateTime(row.startedAt)}
          </p>
        </div>
      ),
    },
    { key: 'recipients', header: 'Recipients', align: 'right', render: (row) => formatCount(row.recipients) },
    { key: 'sent', header: 'Sent', align: 'right', render: (row) => formatCount(row.sent) },
    { key: 'delivered', header: 'Delivered', align: 'right', render: (row) => `${formatCount(row.delivered)} · ${formatRate(row.deliveryRate)}` },
    { key: 'read', header: 'Read', align: 'right', render: (row) => `${formatCount(row.read)} · ${formatRate(row.readRate)}` },
    { key: 'failed', header: 'Failed', align: 'right', render: (row) => formatCount(row.failed) },
    { key: 'pending', header: 'Pending', align: 'right', render: (row) => formatCount(row.pending) },
  ];
  const templateColumns: Array<Column<TemplateAnalyticsRow>> = [
    {
      key: 'name',
      header: 'Template',
      className: 'min-w-[200px]',
      render: (row) => (
        <span className="font-mono text-xs text-foreground">
          {row.name} <span className="text-muted-foreground">({row.language})</span>
        </span>
      ),
    },
    { key: 'sends', header: 'Sends', align: 'right', render: (row) => formatCount(row.sends) },
    { key: 'delivered', header: 'Delivered', align: 'right', render: (row) => `${formatCount(row.delivered)} · ${formatRate(row.deliveryRate)}` },
    { key: 'read', header: 'Read', align: 'right', render: (row) => `${formatCount(row.read)} · ${formatRate(row.readRate)}` },
    { key: 'failed', header: 'Failed', align: 'right', render: (row) => formatCount(row.failed) },
  ];

  return (
    <div className="space-y-6">
      <Loaded state={state} skeleton={<Skeleton className="h-40 w-full" />}>
        {(data) => (
          <div className="grid gap-4 xl:grid-cols-3">
            <SectionCard title="Campaigns launched" description="WhatsApp campaigns that started in the period." className="xl:col-span-2">
              <div className="grid grid-cols-3 gap-4 sm:grid-cols-6">
                <Stat label="Launched" value={formatCount(data.totals.launched)} />
                <Stat label="Recipients" value={formatCount(data.totals.recipients)} />
                <Stat label="Sent" value={formatCount(data.totals.sent)} />
                <Stat label="Delivered" value={formatCount(data.totals.delivered)} />
                <Stat label="Read" value={formatCount(data.totals.read)} />
                <Stat label="Failed" value={formatCount(data.totals.failed)} />
              </div>
            </SectionCard>
            <SectionCard title="Rates" description="Same definitions as Messages.">
              <div className="grid grid-cols-3 gap-3">
                <Stat label="Delivery" value={formatRate(data.rates.deliveryRate)} />
                <Stat label="Read" value={formatRate(data.rates.readRate)} />
                <Stat label="Failure" value={formatRate(data.rates.failureRate)} />
              </div>
            </SectionCard>
          </div>
        )}
      </Loaded>
      <SectionCard title="Campaign performance">
        <PagedTable
          label="Campaign figures"
          state={list.state}
          columns={columns}
          rowKey={(row) => row.campaignId}
          page={list.page}
          onPage={list.setPage}
          emptyMessage="No campaigns launched in this period."
        />
      </SectionCard>
      <SectionCard title="Templates" description="Every outbound message that recorded its template: campaigns, the Inbox, automations and the API.">
        <PagedTable
          label="Template figures"
          state={templates.state}
          columns={templateColumns}
          rowKey={(row) => row.templateId}
          page={templates.page}
          onPage={templates.setPage}
          emptyMessage="No template messages in this period."
        />
      </SectionCard>
    </div>
  );
}

