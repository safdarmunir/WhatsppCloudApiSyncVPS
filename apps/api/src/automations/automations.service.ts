import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { Automation, AutomationRun, AutomationStepRun, AutomationVersion, Prisma } from '@cloudvision/database';
import {
  AUTOMATION_GRAPH_INVALID,
  AUTOMATION_LIMIT_REACHED,
  emptyAutomationGraph,
  findTriggerNode,
  validateAutomationGraph,
  type AutomationDetail,
  type AutomationGraph,
  type AutomationGraphIssue,
  type AutomationLimitView,
  type AutomationListResult,
  type AutomationRunCounts,
  type AutomationRunDetail,
  type AutomationRunListResult,
  type AutomationRunSummary,
  type AutomationStepRunView,
  type AutomationSummary,
  type AutomationTriggerSummary,
  type CreateAutomationInput,
  type ListAutomationRunsQuery,
  type UpdateAutomationInput,
} from '@cloudvision/shared';
import { loadEnv } from '../env';
import { PrismaService } from '../prisma/prisma.service';
import {
  automationsDenial,
  entitlementForbidden,
  loadWorkspaceEntitlements,
} from '../entitlements/plan-entitlements';
import { parseWebhookUrl } from '../outbound-webhooks/webhook-destination';
import { countBodyPlaceholders } from '../templates/templates.service';
import { graphsEqual, parseDraftGraph, parseStoredGraph } from './automation-graph';
import { AutomationEngineService } from './automation-engine.service';

export interface TenantScope {
  organizationId: string;
  companyId: string;
}

type AutomationWithVersion = Automation & { publishedVersion: AutomationVersion | null };

/** 403 carrying the exact shape the API contract promises. */
export function automationLimitReached(details: AutomationLimitView & { requested: number }): ForbiddenException {
  const { limit, used, remaining, requested } = details;
  return new ForbiddenException({
    statusCode: 403,
    code: AUTOMATION_LIMIT_REACHED,
    message:
      limit === 0
        ? 'Automations are not included in this workspace’s current plan.'
        : `This plan allows ${limit} active automation(s) and ${used} are active.`,
    details: { limit, used, remaining, requested },
  });
}

/** 422 listing every graph problem at once, so the builder can show them together. */
export function automationGraphInvalid(issues: AutomationGraphIssue[]): UnprocessableEntityException {
  return new UnprocessableEntityException({
    statusCode: 422,
    code: AUTOMATION_GRAPH_INVALID,
    message: issues[0]?.message ?? 'This automation cannot be published yet.',
    details: { issues },
  });
}

/**
 * Automations CRUD, publishing and run history.
 *
 * Every read and write is scoped by (organizationId, companyId) taken from
 * the authenticated session — never from the request body — so one
 * workspace can neither see nor touch another's automations.
 */
@Injectable()
export class AutomationsService {
  public constructor(
    private readonly prisma: PrismaService,
    private readonly engine: AutomationEngineService,
  ) {}

  // --- reads --------------------------------------------------------------

  public async list(scope: TenantScope, page = 1, pageSize = 20, includeArchived = false): Promise<AutomationListResult> {
    const where: Prisma.AutomationWhereInput = {
      ...scope,
      ...(includeArchived ? {} : { status: { not: 'ARCHIVED' } }),
    };
    const [rows, total, limit] = await Promise.all([
      this.prisma.automation.findMany({
        where,
        include: { publishedVersion: true },
        orderBy: { updatedAt: 'desc' },
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      this.prisma.automation.count({ where }),
      this.limits(scope),
    ]);
    const counts = await this.runCounts(scope, rows.map((row) => row.id));
    return {
      automations: rows.map((row) => this.toSummary(row, counts.get(row.id))),
      total,
      page,
      pageSize,
      limit,
    };
  }

  public async get(scope: TenantScope, id: string): Promise<AutomationDetail> {
    const row = await this.require(scope, id);
    const counts = await this.runCounts(scope, [row.id]);
    const draft = parseDraftGraph(row.draftGraph);
    const published = row.publishedVersion ? parseStoredGraph(row.publishedVersion.graphDefinition) : null;
    return {
      ...this.toSummary(row, counts.get(row.id)),
      graph: draft,
      publishedGraph: published,
      publishedAt: row.publishedVersion?.publishedAt.toISOString() ?? null,
      hasUnpublishedChanges: !graphsEqual(draft, published),
    };
  }

  /** Current plan limit and how much of it is used — the frontend never hardcodes plan numbers. */
  public async limits(scope: TenantScope): Promise<AutomationLimitView> {
    const entitlements = await loadWorkspaceEntitlements(this.prisma, scope.organizationId, scope.companyId);
    const limit = entitlements.automations.activeLimit;
    const used = await this.prisma.automation.count({ where: { ...scope, status: 'ACTIVE' } });
    return { limit, used, remaining: Math.max(0, limit - used) };
  }

  public async listRuns(scope: TenantScope, automationId: string, query: ListAutomationRunsQuery): Promise<AutomationRunListResult> {
    await this.require(scope, automationId);
    const where: Prisma.AutomationRunWhereInput = {
      ...scope,
      automationId,
      ...(query.status ? { status: query.status } : {}),
    };
    const [rows, total] = await Promise.all([
      this.prisma.automationRun.findMany({
        where,
        include: { version: { select: { version: true } } },
        orderBy: { startedAt: 'desc' },
        skip: (query.page - 1) * query.pageSize,
        take: query.pageSize,
      }),
      this.prisma.automationRun.count({ where }),
    ]);
    const contacts = await this.contactsFor(scope, rows);
    return {
      runs: rows.map((row) => this.toRunSummary(row, row.version.version, contacts)),
      total,
      page: query.page,
      pageSize: query.pageSize,
    };
  }

  public async getRun(scope: TenantScope, automationId: string, runId: string): Promise<AutomationRunDetail> {
    await this.require(scope, automationId);
    const run = await this.prisma.automationRun.findFirst({
      where: { ...scope, automationId, id: runId },
      include: { version: true, steps: { orderBy: { startedAt: 'asc' } } },
    });
    if (!run) throw new NotFoundException('Run not found.');
    const contacts = await this.contactsFor(scope, [run]);
    return {
      ...this.toRunSummary(run, run.version.version, contacts),
      steps: run.steps.map((step) => this.toStepView(step)),
      // The version this run executes — never the current draft, so history
      // stays readable after the automation is edited.
      graph: parseStoredGraph(run.version.graphDefinition) ?? emptyAutomationGraph(),
    };
  }

  // --- writes -------------------------------------------------------------

  public async create(scope: TenantScope, userId: string, input: CreateAutomationInput): Promise<AutomationDetail> {
    await this.assertEntitled(scope);
    const graph = (input.graph as AutomationGraph | undefined) ?? emptyAutomationGraph();
    const row = await this.prisma.automation.create({
      data: {
        ...scope,
        name: input.name.trim(),
        description: input.description?.trim() || null,
        // A new automation is always a DRAFT, and drafts never consume the
        // plan's active-automation allowance.
        status: 'DRAFT',
        draftGraph: graph as unknown as Prisma.InputJsonValue,
        createdByUserId: userId,
      },
      include: { publishedVersion: true },
    });
    return this.get(scope, row.id);
  }

  public async update(scope: TenantScope, id: string, input: UpdateAutomationInput): Promise<AutomationDetail> {
    await this.assertEntitled(scope);
    const row = await this.require(scope, id);
    if (row.status === 'ARCHIVED') {
      throw new ConflictException('This automation is archived. Restore it before editing.');
    }
    await this.prisma.automation.update({
      where: { id: row.id },
      data: {
        ...(input.name === undefined ? {} : { name: input.name.trim() }),
        ...(input.description === undefined ? {} : { description: input.description?.trim() || null }),
        // Editing only ever touches the draft: a published version is
        // immutable, so an ACTIVE automation keeps running the graph it was
        // published with until it is published again.
        ...(input.graph === undefined ? {} : { draftGraph: input.graph as unknown as Prisma.InputJsonValue }),
      },
    });
    return this.get(scope, id);
  }

  /**
   * Validates the draft and, if it passes, freezes it into a new immutable
   * version. Publishing alone does not activate — `activate` is the step
   * that checks the plan limit.
   */
  public async publish(scope: TenantScope, id: string, userId: string): Promise<AutomationDetail> {
    await this.assertEntitled(scope);
    const row = await this.require(scope, id);
    if (row.status === 'ARCHIVED') {
      throw new ConflictException('This automation is archived. Restore it before publishing.');
    }
    const graph = parseDraftGraph(row.draftGraph);
    const issues = await this.validate(scope, graph);
    if (issues.length > 0) throw automationGraphInvalid(issues);

    await this.prisma.$transaction(async (tx) => {
      const latest = await tx.automationVersion.findFirst({
        where: { automationId: row.id },
        orderBy: { version: 'desc' },
        select: { version: true },
      });
      const version = await tx.automationVersion.create({
        data: {
          automationId: row.id,
          organizationId: scope.organizationId,
          companyId: scope.companyId,
          version: (latest?.version ?? 0) + 1,
          graphDefinition: graph as unknown as Prisma.InputJsonValue,
          publishedByUserId: userId,
        },
      });
      await tx.automation.update({ where: { id: row.id }, data: { publishedVersionId: version.id } });
    });
    return this.get(scope, id);
  }

  /**
   * Publishes the draft if needed, then makes the automation ACTIVE — the
   * only state in which new inbound messages start runs.
   */
  public async activate(scope: TenantScope, id: string, userId: string): Promise<AutomationDetail> {
    await this.assertEntitled(scope);
    const row = await this.require(scope, id);
    if (row.status === 'ARCHIVED') {
      throw new ConflictException('This automation is archived. Restore it before activating.');
    }

    const draft = parseDraftGraph(row.draftGraph);
    const published = row.publishedVersion ? parseStoredGraph(row.publishedVersion.graphDefinition) : null;
    if (!row.publishedVersionId || !graphsEqual(draft, published)) {
      await this.publish(scope, id, userId);
    }

    if (row.status !== 'ACTIVE') {
      const limit = await this.limits(scope);
      // DRAFT and PAUSED automations are not counted, so pausing one frees
      // its slot immediately.
      if (limit.used >= limit.limit) {
        throw automationLimitReached({ ...limit, requested: 1 });
      }
      // Re-checked as a conditional UPDATE so two concurrent activations
      // cannot both pass the count above and exceed the plan.
      const claimed = await this.prisma.$executeRaw`
        UPDATE "automations"
           SET "status" = 'ACTIVE'::"AutomationStatus", "updated_at" = NOW()
         WHERE "id" = ${row.id}::uuid
           AND "status" <> 'ACTIVE'::"AutomationStatus"
           AND (
             SELECT COUNT(*) FROM "automations" AS a
              WHERE a."organization_id" = ${scope.organizationId}::uuid
                AND a."company_id" = ${scope.companyId}::uuid
                AND a."status" = 'ACTIVE'::"AutomationStatus"
           ) < ${limit.limit}
      `;
      if (claimed === 0) {
        const fresh = await this.limits(scope);
        throw automationLimitReached({ ...fresh, requested: 1 });
      }
    }
    return this.get(scope, id);
  }

  /**
   * Stops new triggers. Runs already in flight continue — a customer who is
   * mid-conversation never gets a half-finished automation.
   */
  public async pause(scope: TenantScope, id: string): Promise<AutomationDetail> {
    await this.assertEntitled(scope);
    const row = await this.require(scope, id);
    if (row.status !== 'ACTIVE') {
      throw new ConflictException('Only an active automation can be paused.');
    }
    await this.prisma.automation.update({ where: { id: row.id }, data: { status: 'PAUSED' } });
    return this.get(scope, id);
  }

  /** Hidden from the normal list, starts no new runs, keeps all history. */
  public async archive(scope: TenantScope, id: string): Promise<AutomationDetail> {
    await this.assertEntitled(scope);
    const row = await this.require(scope, id);
    await this.prisma.automation.update({ where: { id: row.id }, data: { status: 'ARCHIVED' } });
    return this.get(scope, id);
  }

  public async restore(scope: TenantScope, id: string): Promise<AutomationDetail> {
    await this.assertEntitled(scope);
    const row = await this.require(scope, id);
    if (row.status !== 'ARCHIVED') {
      throw new ConflictException('Only an archived automation can be restored.');
    }
    // Restored as a draft: re-activating is an explicit, limit-checked step.
    await this.prisma.automation.update({ where: { id: row.id }, data: { status: 'DRAFT' } });
    return this.get(scope, id);
  }

  /** Copies the draft graph into a brand-new DRAFT automation. */
  public async duplicate(scope: TenantScope, id: string, userId: string): Promise<AutomationDetail> {
    await this.assertEntitled(scope);
    const row = await this.require(scope, id);
    const copy = await this.prisma.automation.create({
      data: {
        ...scope,
        name: `${row.name} (copy)`.slice(0, 120),
        description: row.description,
        status: 'DRAFT',
        draftGraph: row.draftGraph as Prisma.InputJsonValue,
        createdByUserId: userId,
      },
    });
    return this.get(scope, copy.id);
  }

  /** Cancels every unfinished run of one automation. History is never deleted. */
  public async cancelActiveRuns(scope: TenantScope, id: string): Promise<{ cancelled: number }> {
    await this.assertEntitled(scope);
    await this.require(scope, id);
    return { cancelled: await this.engine.cancelRuns(scope.organizationId, scope.companyId, id) };
  }

  /**
   * Structural rules from the shared validator, plus the two checks that
   * need the database: the template must exist and be APPROVED in *this*
   * workspace, and the webhook URL must satisfy the same SSRF policy
   * outbound tenant webhooks use.
   */
  public async validate(scope: TenantScope, graph: AutomationGraph): Promise<AutomationGraphIssue[]> {
    const templateIds = graph.nodes
      .filter((node) => node.type === 'ACTION_SEND_TEMPLATE')
      .map((node) => (node.type === 'ACTION_SEND_TEMPLATE' ? node.config.templateId : null))
      .filter((value): value is string => typeof value === 'string');

    const templates = new Map<string, { status: string; name: string; bodyParameterCount: number }>();
    if (templateIds.length > 0) {
      const rows = await this.prisma.whatsAppTemplate.findMany({
        where: { ...scope, id: { in: templateIds } },
        select: { id: true, name: true, status: true, components: true },
      });
      for (const row of rows) {
        templates.set(row.id, {
          status: row.status,
          name: row.name,
          bodyParameterCount: countBodyPlaceholders(row.components),
        });
      }
    }

    const usesAi = graph.nodes.some((node) => node.type === 'ACTION_AI_AGENT');
    const aiAgentAvailable = usesAi
      ? (await this.prisma.aiAgent.count({ where: { ...scope, status: { in: ['ACTIVE', 'DRAFT', 'PAUSED'] } } })) > 0
      : undefined;

    return validateAutomationGraph(graph, {
      templates,
      aiAgentAvailable,
      isWebhookUrlAllowed: (url) => {
        try {
          // Structural + private-network policy only, under the same
          // environment switch outbound tenant webhooks use. DNS is resolved
          // again at send time, on every attempt.
          parseWebhookUrl(url, {
            allowPrivateNetworks: loadEnv().OUTBOUND_WEBHOOKS_ALLOW_PRIVATE_DESTINATIONS,
          });
          return true;
        } catch {
          return false;
        }
      },
    });
  }

  // --- helpers ------------------------------------------------------------

  private async assertEntitled(scope: TenantScope): Promise<void> {
    const entitlements = await loadWorkspaceEntitlements(this.prisma, scope.organizationId, scope.companyId);
    const denial = automationsDenial(entitlements);
    if (denial) throw entitlementForbidden(denial);
  }

  private async require(scope: TenantScope, id: string): Promise<AutomationWithVersion> {
    const row = await this.prisma.automation.findFirst({
      where: { ...scope, id },
      include: { publishedVersion: true },
    });
    // Another tenant's automation is indistinguishable from one that does
    // not exist.
    if (!row) throw new NotFoundException('Automation not found.');
    return row;
  }

  private async runCounts(scope: TenantScope, automationIds: string[]): Promise<Map<string, AutomationRunCounts>> {
    const counts = new Map<string, AutomationRunCounts>();
    if (automationIds.length === 0) return counts;
    const grouped = await this.prisma.automationRun.groupBy({
      by: ['automationId', 'status'],
      where: { ...scope, automationId: { in: automationIds } },
      _count: { _all: true },
    });
    for (const row of grouped) {
      const current =
        counts.get(row.automationId) ??
        { total: 0, running: 0, waiting: 0, completed: 0, failed: 0, cancelled: 0 };
      const amount = row._count._all;
      current.total += amount;
      if (row.status === 'RUNNING') current.running += amount;
      if (row.status === 'WAITING') current.waiting += amount;
      if (row.status === 'COMPLETED') current.completed += amount;
      if (row.status === 'FAILED') current.failed += amount;
      if (row.status === 'CANCELLED') current.cancelled += amount;
      counts.set(row.automationId, current);
    }
    return counts;
  }

  private async contactsFor(
    scope: TenantScope,
    runs: Array<Pick<AutomationRun, 'contactId'>>,
  ): Promise<Map<string, { id: string; waId: string; displayName: string | null }>> {
    const ids = [...new Set(runs.map((run) => run.contactId).filter((value): value is string => !!value))];
    const map = new Map<string, { id: string; waId: string; displayName: string | null }>();
    if (ids.length === 0) return map;
    const rows = await this.prisma.contact.findMany({
      where: { ...scope, id: { in: ids } },
      select: { id: true, waId: true, displayName: true },
    });
    for (const row of rows) map.set(row.id, row);
    return map;
  }

  private toSummary(row: AutomationWithVersion, counts: AutomationRunCounts | undefined): AutomationSummary {
    const graph = row.publishedVersion
      ? parseStoredGraph(row.publishedVersion.graphDefinition) ?? parseDraftGraph(row.draftGraph)
      : parseDraftGraph(row.draftGraph);
    return {
      id: row.id,
      name: row.name,
      description: row.description,
      status: row.status,
      publishedVersion: row.publishedVersion?.version ?? null,
      trigger: this.toTriggerSummary(graph),
      runs: counts ?? { total: 0, running: 0, waiting: 0, completed: 0, failed: 0, cancelled: 0 },
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  private toTriggerSummary(graph: AutomationGraph): AutomationTriggerSummary | null {
    const trigger = findTriggerNode(graph);
    if (!trigger || trigger.type !== 'TRIGGER_MESSAGE_RECEIVED') return null;
    return { operator: trigger.config.operator, value: trigger.config.value?.trim() || null };
  }

  private toRunSummary(
    run: AutomationRun,
    version: number,
    contacts: Map<string, { id: string; waId: string; displayName: string | null }>,
  ): AutomationRunSummary {
    const completedAt = run.completedAt?.getTime() ?? Date.now();
    return {
      id: run.id,
      automationId: run.automationId,
      automationVersion: version,
      status: run.status,
      contact: run.contactId ? contacts.get(run.contactId) ?? null : null,
      conversationId: run.conversationId,
      triggerMessageId: run.triggerMessageId,
      triggerText: run.triggerText,
      currentNodeId: run.currentNodeId,
      stepsExecuted: run.stepsExecuted,
      errorCode: run.errorCode,
      errorMessage: run.errorMessage,
      startedAt: run.startedAt.toISOString(),
      completedAt: run.completedAt?.toISOString() ?? null,
      durationMs: Math.max(0, completedAt - run.startedAt.getTime()),
    };
  }

  private toStepView(step: AutomationStepRun): AutomationStepRunView {
    return {
      id: step.id,
      nodeId: step.nodeId,
      nodeType: step.nodeType,
      status: step.status,
      attempt: step.attempt,
      branch: (step.branch as AutomationStepRunView['branch']) ?? null,
      // Already safe by construction (see AutomationEngineService): ids,
      // statuses and timestamps only — never a token or a request body.
      output: (step.output as Record<string, unknown> | null) ?? null,
      errorCode: step.errorCode,
      errorMessage: step.errorMessage,
      startedAt: step.startedAt.toISOString(),
      completedAt: step.completedAt?.toISOString() ?? null,
    };
  }
}
