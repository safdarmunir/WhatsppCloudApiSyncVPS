import {
  BadRequestException,
  Controller,
  Get,
  Header,
  NotFoundException,
  Param,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import type { z, ZodTypeAny } from 'zod';
import {
  ANALYTICS_EXPORT_MAX_ROWS,
  ANALYTICS_EXPORT_REPORTS,
  ANALYTICS_MAX_PAGE_SIZE,
  AnalyticsRangeError,
  analyticsRangeQuerySchema,
  analyticsTableQuerySchema,
  MESSAGE_SOURCE_LABELS,
  PERMISSIONS,
  toCsv,
  type AnalyticsExportReport,
  type AnalyticsPage,
  type AnalyticsRange,
  type AnalyticsTableQuery,
  type RequestActor,
} from '@cloudvision/shared';
import { SessionGuard } from '../common/session.guard';
import { TenantRequiredGuard } from '../common/tenant-required.guard';
import { WorkspaceApprovedGuard } from '../common/workspace-approved.guard';
import { PermissionGuard } from '../common/permission.guard';
import { RequirePermission } from '../common/permission.decorator';
import { CurrentActor } from '../common/current-actor.decorator';
import { RateLimit, RateLimitGuard } from '../common/rate-limit.guard';
import { AnalyticsService } from './analytics.service';
import type { TenantScope } from './analytics-sql';

function parse<S extends ZodTypeAny>(schema: S, value: unknown): z.output<S> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new BadRequestException(parsed.error.issues.map((issue) => issue.message).join(' '));
  }
  return parsed.data;
}

function scopeOf(actor: RequestActor): TenantScope {
  const tenant = actor.tenant!;
  return { organizationId: tenant.organizationId, companyId: tenant.companyId };
}

const fixed = (value: number | null, digits = 4) => (value === null ? null : Number(value.toFixed(digits)));

/**
 * Read-only reporting. The workspace always comes from the session's tenant
 * — no route takes an organization, company, agent, campaign or automation
 * id — so there is nothing in the URL that could point a request at another
 * workspace. Sections are separate endpoints so one slow or failing report
 * never blanks the whole page.
 */
@Controller('analytics')
@UseGuards(SessionGuard, TenantRequiredGuard, WorkspaceApprovedGuard, PermissionGuard, RateLimitGuard)
@RateLimit({ points: 240, durationSeconds: 60, keyPrefix: 'analytics.read' })
export class AnalyticsController {
  public constructor(private readonly analytics: AnalyticsService) {}

  private async range(actor: RequestActor, query: unknown): Promise<{ scope: TenantScope; range: AnalyticsRange }> {
    const scope = scopeOf(actor);
    try {
      return { scope, range: await this.analytics.range(scope, parse(analyticsRangeQuerySchema, query)) };
    } catch (error) {
      if (error instanceof AnalyticsRangeError) throw new BadRequestException(error.message);
      throw error;
    }
  }

  private async table(actor: RequestActor, query: unknown) {
    const table = parse(analyticsTableQuerySchema, query);
    return { ...(await this.range(actor, table)), table };
  }

  @Get('overview')
  @RequirePermission(PERMISSIONS.ANALYTICS_VIEW)
  public async overview(@CurrentActor() actor: RequestActor, @Query() query: unknown) {
    const { scope, range } = await this.range(actor, query);
    return this.analytics.overview(scope, range);
  }

  @Get('messages')
  @RequirePermission(PERMISSIONS.ANALYTICS_VIEW)
  public async messages(@CurrentActor() actor: RequestActor, @Query() query: unknown) {
    const { scope, range } = await this.range(actor, query);
    return this.analytics.messages(scope, range);
  }

  @Get('inbox')
  @RequirePermission(PERMISSIONS.ANALYTICS_VIEW)
  public async inbox(@CurrentActor() actor: RequestActor, @Query() query: unknown) {
    const { scope, range } = await this.range(actor, query);
    return this.analytics.inbox(scope, range);
  }

  @Get('inbox/agents')
  @RequirePermission(PERMISSIONS.ANALYTICS_VIEW)
  public async agents(@CurrentActor() actor: RequestActor, @Query() query: unknown) {
    const { scope, range, table } = await this.table(actor, query);
    return this.analytics.agents(scope, range, table);
  }

  @Get('ai')
  @RequirePermission(PERMISSIONS.ANALYTICS_VIEW)
  public async ai(@CurrentActor() actor: RequestActor, @Query() query: unknown) {
    const { scope, range } = await this.range(actor, query);
    return this.analytics.ai(scope, range);
  }

  @Get('automations')
  @RequirePermission(PERMISSIONS.ANALYTICS_VIEW)
  public async automations(@CurrentActor() actor: RequestActor, @Query() query: unknown) {
    const { scope, range } = await this.range(actor, query);
    return this.analytics.automations(scope, range);
  }

  @Get('automations/list')
  @RequirePermission(PERMISSIONS.ANALYTICS_VIEW)
  public async automationRows(@CurrentActor() actor: RequestActor, @Query() query: unknown) {
    const { scope, range, table } = await this.table(actor, query);
    return this.analytics.automationRows(scope, range, table);
  }

  @Get('automations/failures')
  @RequirePermission(PERMISSIONS.ANALYTICS_VIEW)
  public async automationFailures(@CurrentActor() actor: RequestActor, @Query() query: unknown) {
    const { scope, range, table } = await this.table(actor, query);
    return this.analytics.automationFailures(scope, range, table);
  }

  @Get('campaigns')
  @RequirePermission(PERMISSIONS.ANALYTICS_VIEW)
  public async campaigns(@CurrentActor() actor: RequestActor, @Query() query: unknown) {
    const { scope, range } = await this.range(actor, query);
    return this.analytics.campaigns(scope, range);
  }

  @Get('campaigns/list')
  @RequirePermission(PERMISSIONS.ANALYTICS_VIEW)
  public async campaignRows(@CurrentActor() actor: RequestActor, @Query() query: unknown) {
    const { scope, range, table } = await this.table(actor, query);
    return this.analytics.campaignRows(scope, range, table);
  }

  @Get('templates')
  @RequirePermission(PERMISSIONS.ANALYTICS_VIEW)
  public async templates(@CurrentActor() actor: RequestActor, @Query() query: unknown) {
    const { scope, range, table } = await this.table(actor, query);
    return this.analytics.templateRows(scope, range, table);
  }

  @Get('audience')
  @RequirePermission(PERMISSIONS.ANALYTICS_VIEW)
  public async audience(@CurrentActor() actor: RequestActor, @Query() query: unknown) {
    const { scope, range } = await this.range(actor, query);
    return this.analytics.audience(scope, range);
  }

  @Get('quota')
  @RequirePermission(PERMISSIONS.ANALYTICS_VIEW)
  public async quota(@CurrentActor() actor: RequestActor) {
    return this.analytics.quotaUsage(scopeOf(actor));
  }

  /**
   * CSV of one report, for the same range the page shows. Admin-only
   * (ANALYTICS_EXPORT). Columns are fixed per report: aggregate figures,
   * names of the workspace's own campaigns/automations/teammates, and never
   * contact details, message text, prompts or credentials.
   */
  @Get('export/:report')
  @RequirePermission(PERMISSIONS.ANALYTICS_EXPORT)
  @RateLimit({ points: 20, durationSeconds: 60, keyPrefix: 'analytics.export' })
  @Header('cache-control', 'no-store')
  public async export(
    @CurrentActor() actor: RequestActor,
    @Param('report') report: string,
    @Query() query: unknown,
    @Res() res: Response,
  ): Promise<void> {
    if (!(ANALYTICS_EXPORT_REPORTS as readonly string[]).includes(report)) {
      throw new NotFoundException('Unknown report.');
    }
    const { scope, range } = await this.range(actor, query);
    const csv = await this.buildCsv(report as AnalyticsExportReport, scope, range);
    res.setHeader('content-type', 'text/csv; charset=utf-8');
    res.setHeader('content-disposition', `attachment; filename="cloudvision-${report}-${range.from}-to-${range.to}.csv"`);
    res.send(csv);
  }

  private async buildCsv(report: AnalyticsExportReport, scope: TenantScope, range: AnalyticsRange): Promise<string> {
    switch (report) {
      case 'messages': {
        const data = await this.analytics.messages(scope, range);
        const rows: Array<Array<string | number | null>> = data.trend.map((point) => [
          point.bucket,
          point.inbound,
          point.outbound,
          point.delivered,
          point.read,
          point.failed,
        ]);
        rows.push([]);
        rows.push(['Source', 'Outbound', 'Delivered', 'Read', 'Failed']);
        for (const source of data.sources) {
          rows.push([MESSAGE_SOURCE_LABELS[source.source], source.outbound, source.delivered, source.read, source.failed]);
        }
        return toCsv([`Period (${range.timeZone})`, 'Inbound', 'Outbound', 'Delivered', 'Read', 'Failed'], rows);
      }
      case 'agents': {
        const rows = await this.allPages((table) => this.analytics.agents(scope, range, table));
        return toCsv(
          ['Agent', 'Role', 'Membership', 'Assigned (open now)', 'Human replies', 'Conversations handled', 'Resolved', 'First responses', 'Avg first response (s)', 'Median first response (s)'],
          rows.map((row) => [
            row.name,
            row.role,
            row.membershipStatus,
            row.assignedOpen,
            row.humanReplies,
            row.conversationsHandled,
            row.resolved,
            row.firstResponses,
            seconds(row.avgFirstResponseMs),
            seconds(row.medianFirstResponseMs),
          ]),
        );
      }
      case 'campaigns': {
        const rows = await this.allPages((table) => this.analytics.campaignRows(scope, range, table));
        return toCsv(
          ['Campaign', 'Status', 'Created', 'Launched', 'Recipients', 'Sent', 'Delivered', 'Read', 'Failed', 'Pending', 'Delivery rate', 'Read rate', 'Failure rate'],
          rows.map((row) => [
            row.name,
            row.status,
            row.createdAt,
            row.startedAt,
            row.recipients,
            row.sent,
            row.delivered,
            row.read,
            row.failed,
            row.pending,
            fixed(row.deliveryRate),
            fixed(row.readRate),
            fixed(row.failureRate),
          ]),
        );
      }
      case 'ai': {
        const data = await this.analytics.ai(scope, range);
        const rows: Array<Array<string | number | null>> = data.providers.map((row) => [
          row.provider,
          row.model,
          row.generations,
          row.failed,
          row.avgLatencyMs,
          row.totalTokens,
        ]);
        rows.push([]);
        rows.push(['Outcome', 'Generations']);
        for (const outcome of data.outcomes) rows.push([outcome.status, outcome.count]);
        return toCsv(['Provider', 'Model', 'Generations', 'Failed', 'Avg latency (ms)', 'Total tokens'], rows);
      }
      case 'automations': {
        const rows = await this.allPages((table) => this.analytics.automationRows(scope, range, table));
        return toCsv(
          ['Automation', 'Status', 'Runs', 'Completed', 'Failed', 'Completion rate', 'Avg duration (s)', 'Last run'],
          rows.map((row) => [
            row.name,
            row.status,
            row.runs,
            row.completed,
            row.failed,
            fixed(row.completionRate),
            seconds(row.avgDurationMs),
            row.lastRunAt,
          ]),
        );
      }
    }
  }

  /** Walks a paged report to the export ceiling, one bounded page at a time. */
  private async allPages<Row>(load: (table: AnalyticsTableQuery) => Promise<AnalyticsPage<Row>>): Promise<Row[]> {
    const rows: Row[] = [];
    for (let page = 1; rows.length < ANALYTICS_EXPORT_MAX_ROWS; page += 1) {
      const result = await load({ range: 'custom', page, pageSize: ANALYTICS_MAX_PAGE_SIZE });
      rows.push(...result.rows);
      if (result.rows.length < ANALYTICS_MAX_PAGE_SIZE || rows.length >= result.total) break;
    }
    return rows.slice(0, ANALYTICS_EXPORT_MAX_ROWS);
  }
}

function seconds(ms: number | null): number | null {
  return ms === null ? null : Math.round(ms / 100) / 10;
}
