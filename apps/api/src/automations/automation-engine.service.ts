import { createHash, randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { Prisma, type AutomationRun, type AutomationStepRun } from '@cloudvision/database';
import {
  AUTOMATION_MAX_STEPS_PER_RUN,
  delayToMinutes,
  findNode,
  matchesText,
  nextNodeId,
  type AutomationBranch,
  type AutomationGraph,
  type AutomationNode,
} from '@cloudvision/shared';
import { PrismaService } from '../prisma/prisma.service';
import { InboxService } from '../inbox/inbox.service';
import { TemplatesService } from '../templates/templates.service';
import {
  isOutboundMessageLimitError,
  OutboundMessageQuotaService,
} from '../entitlements/outbound-message-quota.service';
import { isContactLimitError } from '../entitlements/contact-quota.service';
import {
  checkWebhookDestination,
  OUTBOUND_WEBHOOK_DESTINATION_POLICY,
  sendWebhookRequest,
  WebhookDestinationError,
  WebhookRequestError,
  type WebhookDestinationPolicy,
} from '../outbound-webhooks/webhook-destination';
import {
  isRetryableSendFailure,
  sendFailureRetryAfterMs,
} from '../whatsapp/meta-send-failure';
import { AiResponseService } from '../ai/ai-response.service';
import { parseStoredGraph } from './automation-graph';
import { AutomationQueueService } from './automation-queue.service';

/** Total attempts for one retryable step (the first plus two retries). */
export const AUTOMATION_STEP_MAX_ATTEMPTS = 3;
/** Backoff before each retry, indexed by attempts made so far - 1. */
export const AUTOMATION_STEP_RETRY_DELAYS_MS = [30_000, 2 * 60_000] as const;
/** Whole-request bound on a webhook node. */
export const AUTOMATION_WEBHOOK_TIMEOUT_MS = 10_000;
/** Bytes of a webhook response kept for the run history. */
const RESPONSE_PREVIEW_BYTES = 200;
/**
 * How long a claim is honoured before its holder is presumed crashed. Well
 * above the slowest step (a Meta send, or a webhook at full timeout).
 */
export const AUTOMATION_RUN_LEASE_MS = 5 * 60_000;
const SWEEP_BATCH = 200;
const USER_AGENT = 'CloudVision-Automations/1.0';

export type AutomationStepOutcome =
  | 'advanced'
  | 'completed'
  | 'waiting'
  | 'retrying'
  | 'failed'
  | 'skipped'
  | 'superseded';

export interface AutomationSweepResult {
  enqueued: number;
  enqueueFailed: boolean;
}

interface ClaimedRun {
  id: string;
  claimToken: string;
  organizationId: string;
  companyId: string;
  automationId: string;
  automationVersionId: string;
  currentNodeId: string | null;
  stepsExecuted: number;
}

/** What executing one node decided. */
type StepResult =
  | { kind: 'done'; branch?: AutomationBranch; output?: Record<string, unknown> }
  | { kind: 'wait'; resumeAt: Date; output?: Record<string, unknown> }
  | { kind: 'retry'; errorCode: string; errorMessage: string; retryAfterMs?: number | null; refundQuota?: boolean }
  | { kind: 'fail'; errorCode: string; errorMessage: string };

function safePreview(text: string): string | null {
  const cleaned = Array.from(text)
    .filter((ch) => {
      const code = ch.charCodeAt(0);
      return code === 9 || code === 10 || code === 13 || (code >= 32 && code !== 127);
    })
    .join('')
    .slice(0, RESPONSE_PREVIEW_BYTES);
  return cleaned.length > 0 ? cleaned : null;
}

/**
 * The idempotency key one send attempt uses.
 *
 * Deterministic per (step, attempt): a duplicate delivery of the *same*
 * attempt reuses the key and the send service replays its existing message
 * instead of sending again, while a *new* attempt gets a fresh key so a
 * retry can actually reach Meta. Formatted as a UUID because
 * Message.clientRequestId is a uuid column.
 */
export function sendIdempotencyKey(stepRunId: string, attempt: number): string {
  const hex = createHash('sha256').update(`automation-step:${stepRunId}:${attempt}`).digest('hex');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `4${hex.slice(13, 16)}`,
    ((parseInt(hex.slice(16, 18), 16) & 0x3f) | 0x80).toString(16).padStart(2, '0') + hex.slice(18, 20),
    hex.slice(20, 32),
  ].join('-');
}

function retryDelayMs(attemptsSoFar: number): number {
  const index = Math.min(Math.max(attemptsSoFar, 1), AUTOMATION_STEP_RETRY_DELAYS_MS.length) - 1;
  return AUTOMATION_STEP_RETRY_DELAYS_MS[index]!;
}

/** Retry on timeouts, rate limiting and server errors; everything else non-2xx is permanent. */
export function isRetryableWebhookStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

/**
 * Executes automation steps — the durable engine behind the Flow Builder.
 *
 * Every rule that keeps this safe under retries lives here:
 *
 * - **PostgreSQL owns execution state.** A job says only "advance run X";
 *   where the run is (`currentNodeId`), when it may resume (`resumeAt`) and
 *   how much it has done (`stepsExecuted`) are columns, never worker memory.
 * - **One claim per run.** The same conditional-UPDATE primitive as
 *   OutboundWebhookDeliveryService: concurrent workers, a duplicate job and a
 *   BullMQ re-delivery all collapse into at most one executing claim, and the
 *   outcome write is fenced by the claim token.
 * - **One AutomationStepRun per (run, node).** A node already COMPLETED is
 *   advanced past, never re-executed — so a retried job cannot send a second
 *   WhatsApp message or reserve quota twice.
 * - **Sends go through the existing services.** InboxService/TemplatesService
 *   own the connection, the 24-hour window, contact quota, monthly outbound
 *   quota, the outbox row and the outbound webhook events. Nothing here talks
 *   to Meta directly, and an automation send spends exactly the same
 *   allowance a manual send does.
 */
@Injectable()
export class AutomationEngineService {
  private readonly logger = new Logger(AutomationEngineService.name);

  /** Per-request timeout for webhook nodes. Only tests shorten it. */
  public webhookTimeoutMs = AUTOMATION_WEBHOOK_TIMEOUT_MS;

  public constructor(
    private readonly prisma: PrismaService,
    private readonly queue: AutomationQueueService,
    private readonly inbox: InboxService,
    private readonly templates: TemplatesService,
    private readonly outboundQuota: OutboundMessageQuotaService,
    private readonly aiResponses: AiResponseService,
    @Inject(OUTBOUND_WEBHOOK_DESTINATION_POLICY) private readonly policy: WebhookDestinationPolicy,
  ) {}

  /**
   * Advances one run by one step. Throws only if the claim itself cannot run
   * (database unreachable) — then nothing was executed and BullMQ retries.
   */
  public async executeStep(runId: string, now: Date = new Date()): Promise<AutomationStepOutcome> {
    const claim = await this.claim(runId, now);
    if (!claim) return 'skipped';

    try {
      return await this.runClaimedStep(claim, now);
    } catch (error) {
      // An unexpected fault (a vanished row, a bug in a node handler) must
      // not leave the run claimed forever: release the claim and let the
      // sweep re-enqueue it.
      this.logger.error(
        `Automation run ${claim.id} step ${claim.currentNodeId ?? 'unknown'} failed unexpectedly: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      await this.releaseClaim(claim);
      throw error;
    }
  }

  /**
   * The claim: one conditional UPDATE. Under READ COMMITTED a second claimer
   * blocks on the row, re-evaluates this WHERE against the winner's committed
   * version and matches nothing — so exactly one caller proceeds.
   *
   * A WAITING run is claimable only once its `resumeAt` has passed, which is
   * what makes a DELAY durable: the delayed BullMQ job is an optimisation,
   * and the sweep can always re-create it from this same condition.
   */
  private async claim(runId: string, now: Date): Promise<ClaimedRun | null> {
    const claimToken = randomUUID();
    const leaseCutoff = new Date(now.getTime() - AUTOMATION_RUN_LEASE_MS);
    const rows = await this.prisma.$queryRaw<
      Array<{
        id: string;
        organizationId: string;
        companyId: string;
        automationId: string;
        automationVersionId: string;
        currentNodeId: string | null;
        stepsExecuted: number;
      }>
    >(Prisma.sql`
      UPDATE "automation_runs" AS r
         SET "status" = 'RUNNING'::"AutomationRunStatus",
             "claimed_at" = ${now},
             "claim_token" = ${claimToken}::uuid,
             "updated_at" = ${now}
       WHERE r."id" = ${runId}::uuid
         AND r."status" IN ('RUNNING'::"AutomationRunStatus", 'WAITING'::"AutomationRunStatus")
         AND (r."resume_at" IS NULL OR r."resume_at" <= ${now})
         AND (r."claimed_at" IS NULL OR r."claimed_at" < ${leaseCutoff})
      RETURNING r."id",
                r."organization_id" AS "organizationId",
                r."company_id" AS "companyId",
                r."automation_id" AS "automationId",
                r."automation_version_id" AS "automationVersionId",
                r."current_node_id" AS "currentNodeId",
                r."steps_executed" AS "stepsExecuted"
    `);
    const row = rows[0];
    return row ? { ...row, stepsExecuted: Number(row.stepsExecuted), claimToken } : null;
  }

  private async runClaimedStep(claim: ClaimedRun, now: Date): Promise<AutomationStepOutcome> {
    const run = await this.prisma.automationRun.findUnique({
      where: { id: claim.id },
      include: { version: { select: { graphDefinition: true } } },
    });
    if (!run) return 'skipped';

    const graph = parseStoredGraph(run.version.graphDefinition);
    if (!graph) {
      return this.failRun(claim, 'graph_unreadable', 'This automation’s published graph could not be read.');
    }
    if (!claim.currentNodeId) {
      return this.completeRun(claim);
    }

    // Loop protection. Cycles are rejected at publish time, so hitting this
    // means something unexpected — fail the run rather than execute forever.
    if (claim.stepsExecuted >= AUTOMATION_MAX_STEPS_PER_RUN) {
      return this.failRun(
        claim,
        'max_steps_exceeded',
        `This run stopped after ${AUTOMATION_MAX_STEPS_PER_RUN} steps.`,
      );
    }

    const node = findNode(graph, claim.currentNodeId);
    if (!node) {
      return this.failRun(claim, 'node_missing', 'A step in this automation no longer exists.');
    }

    const step = await this.openStep(claim, node);
    // Already finished on an earlier attempt (a duplicate job, or a crash
    // after the step committed): advance, never re-execute. This is the rule
    // that stops a retry sending a second WhatsApp message.
    if (step.status === 'COMPLETED') {
      return this.advance(claim, graph, node, (step.branch as AutomationBranch | null) ?? null, { countStep: false });
    }
    if (step.status === 'FAILED') {
      return this.failRun(claim, step.errorCode ?? 'step_failed', step.errorMessage ?? 'A step failed.');
    }

    const result = await this.executeNode(run, node, step, graph);

    switch (result.kind) {
      case 'done': {
        await this.prisma.automationStepRun.update({
          where: { id: step.id },
          data: {
            status: 'COMPLETED',
            branch: result.branch ?? null,
            output: (result.output ?? {}) as Prisma.InputJsonValue,
            completedAt: new Date(),
          },
        });
        return this.advance(claim, graph, node, result.branch ?? null, { countStep: true });
      }
      case 'wait': {
        await this.prisma.automationStepRun.update({
          where: { id: step.id },
          data: {
            status: 'COMPLETED',
            output: (result.output ?? {}) as Prisma.InputJsonValue,
            completedAt: new Date(),
          },
        });
        return this.waitUntil(claim, graph, node, result.resumeAt);
      }
      case 'retry': {
        // The attempt reserved a unit before calling Meta and Meta never
        // accepted the message, so hand it back. One logical automation
        // message therefore costs exactly one unit when it eventually sends,
        // and nothing at all when every attempt hit a transient fault —
        // a workspace is never charged for a message WhatsApp did not take.
        // A permanent rejection (an ordinary 4xx) still stays counted, which
        // is the same rule direct Inbox and public API sends follow; this
        // compensation belongs to the retry, which only the engine performs.
        if (result.refundQuota) {
          await this.outboundQuota.release(run.organizationId, run.companyId);
        }
        if (step.attempt >= AUTOMATION_STEP_MAX_ATTEMPTS) {
          await this.prisma.automationStepRun.update({
            where: { id: step.id },
            data: {
              status: 'FAILED',
              errorCode: result.errorCode,
              errorMessage: `Gave up after ${AUTOMATION_STEP_MAX_ATTEMPTS} attempts. ${result.errorMessage}`.slice(0, 300),
              completedAt: new Date(),
            },
          });
          return this.failRun(claim, result.errorCode, result.errorMessage);
        }
        await this.prisma.automationStepRun.update({
          where: { id: step.id },
          data: { errorCode: result.errorCode, errorMessage: result.errorMessage.slice(0, 300) },
        });
        return this.scheduleRetry(claim, node.id, step.attempt, now, result.retryAfterMs ?? null);
      }
      default: {
        await this.prisma.automationStepRun.update({
          where: { id: step.id },
          data: {
            status: 'FAILED',
            errorCode: result.errorCode,
            errorMessage: result.errorMessage.slice(0, 300),
            completedAt: new Date(),
          },
        });
        return this.failRun(claim, result.errorCode, result.errorMessage);
      }
    }
  }

  /**
   * The step row for this node, created on first sight and re-used on every
   * later attempt. Its id doubles as the send idempotency key
   * (Message.clientRequestId), so a retry of a step whose Meta call already
   * succeeded returns that same message instead of sending again.
   */
  private async openStep(claim: ClaimedRun, node: AutomationNode): Promise<AutomationStepRun> {
    const existing = await this.prisma.automationStepRun.findUnique({
      where: { automationRunId_nodeId: { automationRunId: claim.id, nodeId: node.id } },
    });
    if (!existing) {
      return this.prisma.automationStepRun.create({
        data: {
          automationRunId: claim.id,
          organizationId: claim.organizationId,
          companyId: claim.companyId,
          nodeId: node.id,
          nodeType: node.type,
          status: 'RUNNING',
          attempt: 1,
        },
      });
    }
    if (existing.status === 'RUNNING') {
      // A re-claimed in-flight step: count this as a further attempt.
      return this.prisma.automationStepRun.update({
        where: { id: existing.id },
        data: { attempt: { increment: 1 } },
      });
    }
    return existing;
  }

  private async executeNode(
    run: AutomationRun,
    node: AutomationNode,
    step: AutomationStepRun,
    graph: AutomationGraph,
  ): Promise<StepResult> {
    switch (node.type) {
      case 'CONDITION_MESSAGE_TEXT': {
        const matched = matchesText(run.triggerText, node.config.operator, node.config.value, node.config.caseSensitive);
        const branch: AutomationBranch = matched ? 'YES' : 'NO';
        // A branch with no edge simply ends the run — not a failure.
        const target = nextNodeId(graph, node.id, branch);
        return { kind: 'done', branch, output: { matched, branch, next: target } };
      }
      case 'ACTION_SEND_TEXT':
        return this.sendText(run, node, step);
      case 'ACTION_SEND_TEMPLATE':
        return this.sendTemplate(run, node, step);
      case 'ACTION_DELAY': {
        const minutes = delayToMinutes(node.config.amount, node.config.unit);
        if (!Number.isFinite(minutes) || minutes <= 0) {
          return { kind: 'fail', errorCode: 'delay_invalid', errorMessage: 'This delay is not configured correctly.' };
        }
        const resumeAt = new Date(Date.now() + minutes * 60_000);
        return { kind: 'wait', resumeAt, output: { resumeAt: resumeAt.toISOString(), minutes } };
      }
      case 'ACTION_WEBHOOK':
        return this.callWebhook(run, node);
      case 'ACTION_AI_AGENT':
        return this.runAiAgent(run, node, step);
      default:
        return {
          kind: 'fail',
          errorCode: 'unsupported_node',
          errorMessage: 'This step type is not supported by this version of CloudVision.',
        };
    }
  }

  private async sendText(run: AutomationRun, node: AutomationNode, step: AutomationStepRun): Promise<StepResult> {
    if (node.type !== 'ACTION_SEND_TEXT') return { kind: 'fail', errorCode: 'node_mismatch', errorMessage: 'Step type mismatch.' };
    const body = node.config.text.trim();
    if (!body) return { kind: 'fail', errorCode: 'text_empty', errorMessage: 'This Send Text step has no message.' };
    if (!run.conversationId) {
      return { kind: 'fail', errorCode: 'conversation_missing', errorMessage: 'This run has no conversation to reply to.' };
    }
    try {
      const message = await this.inbox.sendReply({
        organizationId: run.organizationId,
        companyId: run.companyId,
        conversationId: run.conversationId,
        // No user session: an automation acts for the workspace, exactly like
        // a public API send.
        createdByUserId: null,
        source: 'AUTOMATION',
        // Per-attempt idempotency key: a duplicate delivery of this attempt
        // replays the original message, while a scheduled retry is a new
        // attempt and so may actually reach Meta again.
        input: { body, clientRequestId: sendIdempotencyKey(step.id, step.attempt) },
      });
      if (message.status === 'FAILED') {
        return {
          kind: 'fail',
          errorCode: 'send_text_failed',
          errorMessage: 'This message was already attempted and WhatsApp did not accept it.',
        };
      }
      return { kind: 'done', output: { messageId: message.id, status: message.status } };
    } catch (error) {
      return this.mapSendError(error, 'send_text_failed');
    }
  }

  private async sendTemplate(run: AutomationRun, node: AutomationNode, step: AutomationStepRun): Promise<StepResult> {
    if (node.type !== 'ACTION_SEND_TEMPLATE') {
      return { kind: 'fail', errorCode: 'node_mismatch', errorMessage: 'Step type mismatch.' };
    }
    const templateId = node.config.templateId;
    if (!templateId) {
      return { kind: 'fail', errorCode: 'template_missing', errorMessage: 'This step has no template selected.' };
    }
    // Re-read at send time, inside the run's own tenant: a template deleted
    // or un-approved since publish fails this step cleanly rather than
    // sending something unexpected.
    const template = await this.prisma.whatsAppTemplate.findUnique({
      where: {
        organizationId_companyId_id: { organizationId: run.organizationId, companyId: run.companyId, id: templateId },
      },
    });
    if (!template) {
      return { kind: 'fail', errorCode: 'template_not_found', errorMessage: 'The template for this step no longer exists.' };
    }
    if (template.status !== 'APPROVED') {
      return {
        kind: 'fail',
        errorCode: 'template_not_approved',
        errorMessage: `Template "${template.name}" is ${template.status}; only APPROVED templates can be sent.`,
      };
    }
    const contact = run.contactId
      ? await this.prisma.contact.findUnique({
          where: {
            organizationId_companyId_id: {
              organizationId: run.organizationId,
              companyId: run.companyId,
              id: run.contactId,
            },
          },
          select: { waId: true },
        })
      : null;
    if (!contact) {
      return { kind: 'fail', errorCode: 'contact_missing', errorMessage: 'This run has no contact to send to.' };
    }

    try {
      const message = await this.templates.sendTemplate({
        organizationId: run.organizationId,
        companyId: run.companyId,
        createdByUserId: null,
        source: 'AUTOMATION',
        input: {
          to: contact.waId,
          templateName: template.name,
          language: template.language,
          bodyParameters: node.config.bodyParameters,
          headerParameter: node.config.headerParameter ?? undefined,
          clientRequestId: sendIdempotencyKey(step.id, step.attempt),
        },
      });
      if (message.status === 'FAILED') {
        return {
          kind: 'fail',
          errorCode: 'send_template_failed',
          errorMessage: 'This template was already attempted and WhatsApp did not accept it.',
        };
      }
      return { kind: 'done', output: { messageId: message.id, status: message.status, template: template.name } };
    } catch (error) {
      return this.mapSendError(error, 'send_template_failed');
    }
  }

  /**
   * Splits send failures into the two kinds that matter.
   *
   * Transient — Meta was rate limiting (429), timed out (408) or had a server
   * error (5xx). The send services classify this for us (see
   * meta-send-failure.ts, which wraps the single shared `isRetryableMetaError`
   * rule); the engine never re-implements Meta's retry semantics. The
   * reservation this attempt consumed is handed back, so one logical
   * automation message costs exactly one unit however many attempts it takes.
   *
   * Permanent — a quota denial, a closed 24-hour window, a rejected template
   * or an ordinary Meta 4xx: states that retrying in two minutes would not
   * fix, and the Message row already records the failure.
   */
  private mapSendError(error: unknown, fallbackCode: string): StepResult {
    if (isOutboundMessageLimitError(error)) {
      return {
        kind: 'fail',
        errorCode: 'outbound_quota_exhausted',
        errorMessage: 'This workspace has used its monthly outbound message allowance.',
      };
    }
    if (isContactLimitError(error)) {
      return { kind: 'fail', errorCode: 'contact_limit_reached', errorMessage: 'This workspace has reached its contact limit.' };
    }
    const message = error instanceof Error ? error.message : 'The message could not be sent.';
    if (isRetryableSendFailure(error)) {
      return {
        kind: 'retry',
        errorCode: 'meta_unavailable',
        errorMessage: message,
        retryAfterMs: sendFailureRetryAfterMs(error),
        refundQuota: true,
      };
    }
    return { kind: 'fail', errorCode: fallbackCode, errorMessage: message };
  }

  /**
   * Runs the workspace's AI agent for this run's trigger message.
   *
   * Deliberately delegates to the same AiResponseService the Inbox flow uses
   * — there is no second AI engine — so knowledge retrieval, the response
   * contract, handover, the 24-hour window and outbound quota behave
   * identically whether an answer was triggered by an automation or by an
   * inbound message. Passing the step-run id keeps a retried step attached to
   * the original generation rather than paying the provider twice.
   */
  private async runAiAgent(run: AutomationRun, node: AutomationNode, step: AutomationStepRun): Promise<StepResult> {
    if (node.type !== 'ACTION_AI_AGENT') {
      return { kind: 'fail', errorCode: 'node_mismatch', errorMessage: 'Step type mismatch.' };
    }
    if (!run.triggerMessageId) {
      return { kind: 'fail', errorCode: 'ai_no_trigger_message', errorMessage: 'This run has no message for the AI to answer.' };
    }

    const result = await this.aiResponses.runForMessage({
      organizationId: run.organizationId,
      companyId: run.companyId,
      messageId: run.triggerMessageId,
      automationStepRunId: step.id,
      send: node.config.sendReply,
      attempt: step.attempt,
    });

    if (result.outcome === 'RETRY') {
      return {
        kind: 'retry',
        errorCode: result.errorCode ?? 'ai_provider_unavailable',
        errorMessage: 'The AI provider was temporarily unavailable.',
        retryAfterMs: result.retryAfterMs ?? null,
      };
    }
    if (result.outcome === 'FAILED') {
      return {
        kind: 'fail',
        errorCode: result.errorCode ?? 'ai_failed',
        errorMessage: 'The AI agent could not answer this message.',
      };
    }
    // REPLIED / HANDOVER / NO_REPLY / SKIPPED are all successful steps: the
    // flow continues, and the outcome is recorded for the run history.
    return {
      kind: 'done',
      output: { outcome: result.outcome, generationId: result.generationId },
    };
  }

  private async callWebhook(run: AutomationRun, node: AutomationNode): Promise<StepResult> {
    if (node.type !== 'ACTION_WEBHOOK') return { kind: 'fail', errorCode: 'node_mismatch', errorMessage: 'Step type mismatch.' };

    let destination;
    try {
      // The same SSRF policy outbound tenant webhooks use — re-resolved on
      // every attempt, so a URL that was public when published but now
      // resolves to a private address is refused here too.
      destination = await checkWebhookDestination(node.config.url, this.policy);
    } catch (error) {
      if (error instanceof WebhookDestinationError) {
        return error.retryable
          ? { kind: 'retry', errorCode: 'webhook_destination_unavailable', errorMessage: error.message }
          : { kind: 'fail', errorCode: 'webhook_destination_rejected', errorMessage: error.message };
      }
      throw error;
    }

    // Context the receiver needs, merged under the author's own body. Never
    // a token, a signing secret or anything outside this tenant.
    const payload = JSON.stringify({
      ...node.config.body,
      automation: {
        runId: run.id,
        automationId: run.automationId,
        nodeId: node.id,
        organizationId: run.organizationId,
        companyId: run.companyId,
        contactId: run.contactId,
        conversationId: run.conversationId,
        triggerMessageId: run.triggerMessageId,
        triggerText: run.triggerText,
      },
    });

    try {
      const response = await sendWebhookRequest({
        destination,
        headers: { 'content-type': 'application/json', 'user-agent': USER_AGENT },
        body: payload,
        timeoutMs: this.webhookTimeoutMs,
        maxPreviewBytes: RESPONSE_PREVIEW_BYTES,
      });
      const preview = safePreview(response.bodyPreview);
      if (response.status >= 200 && response.status < 300) {
        return { kind: 'done', output: { status: response.status, response: preview } };
      }
      const detail = `The endpoint responded with HTTP ${response.status}.`;
      return isRetryableWebhookStatus(response.status)
        ? { kind: 'retry', errorCode: 'webhook_http_error', errorMessage: detail }
        : { kind: 'fail', errorCode: 'webhook_http_error', errorMessage: detail };
    } catch (error) {
      if (error instanceof WebhookRequestError) {
        return { kind: 'retry', errorCode: 'webhook_request_failed', errorMessage: error.message };
      }
      throw error;
    }
  }

  // --- run state transitions (all fenced by the claim token) --------------

  private async advance(
    claim: ClaimedRun,
    graph: AutomationGraph,
    node: AutomationNode,
    branch: AutomationBranch | null,
    options: { countStep: boolean },
  ): Promise<AutomationStepOutcome> {
    const next = nextNodeId(graph, node.id, branch);
    if (!next) return this.completeRun(claim, options.countStep);

    const written = await this.prisma.automationRun.updateMany({
      where: { id: claim.id, claimToken: claim.claimToken },
      data: {
        currentNodeId: next,
        status: 'RUNNING',
        resumeAt: null,
        claimedAt: null,
        claimToken: null,
        stepsExecuted: options.countStep ? { increment: 1 } : undefined,
      },
    });
    if (written.count === 0) return 'superseded';
    await this.queue.enqueue(claim.id, next);
    return 'advanced';
  }

  private async waitUntil(
    claim: ClaimedRun,
    graph: AutomationGraph,
    node: AutomationNode,
    resumeAt: Date,
  ): Promise<AutomationStepOutcome> {
    const next = nextNodeId(graph, node.id);
    if (!next) return this.completeRun(claim, true);

    const written = await this.prisma.automationRun.updateMany({
      where: { id: claim.id, claimToken: claim.claimToken },
      data: {
        currentNodeId: next,
        status: 'WAITING',
        resumeAt,
        claimedAt: null,
        claimToken: null,
        stepsExecuted: { increment: 1 },
      },
    });
    if (written.count === 0) return 'superseded';
    // The delayed job is an optimisation only: `resumeAt` in PostgreSQL is
    // the durable record, and the sweep re-enqueues anything Redis lost — so
    // a wait survives an API restart, a worker restart and a Redis flush.
    await this.queue.enqueue(claim.id, next, { delayMs: Math.max(0, resumeAt.getTime() - Date.now()) });
    return 'waiting';
  }

  private async scheduleRetry(
    claim: ClaimedRun,
    nodeId: string,
    attemptsSoFar: number,
    now: Date,
    /** Meta's own backoff hint, when it sent one; otherwise the local schedule. */
    retryAfterMs: number | null = null,
  ): Promise<AutomationStepOutcome> {
    const delay = Math.max(retryAfterMs ?? 0, retryDelayMs(attemptsSoFar));
    const resumeAt = new Date(now.getTime() + delay);
    const written = await this.prisma.automationRun.updateMany({
      where: { id: claim.id, claimToken: claim.claimToken },
      data: { status: 'WAITING', resumeAt, claimedAt: null, claimToken: null },
    });
    if (written.count === 0) return 'superseded';
    await this.queue.enqueue(claim.id, nodeId, {
      attempt: attemptsSoFar + 1,
      delayMs: Math.max(0, resumeAt.getTime() - now.getTime()),
    });
    return 'retrying';
  }

  private async completeRun(claim: ClaimedRun, countStep = false): Promise<AutomationStepOutcome> {
    const written = await this.prisma.automationRun.updateMany({
      where: { id: claim.id, claimToken: claim.claimToken },
      data: {
        status: 'COMPLETED',
        currentNodeId: null,
        completedAt: new Date(),
        resumeAt: null,
        claimedAt: null,
        claimToken: null,
        stepsExecuted: countStep ? { increment: 1 } : undefined,
      },
    });
    return written.count === 0 ? 'superseded' : 'completed';
  }

  private async failRun(claim: ClaimedRun, errorCode: string, errorMessage: string): Promise<AutomationStepOutcome> {
    const written = await this.prisma.automationRun.updateMany({
      where: { id: claim.id, claimToken: claim.claimToken },
      data: {
        status: 'FAILED',
        completedAt: new Date(),
        errorCode: errorCode.slice(0, 80),
        errorMessage: errorMessage.slice(0, 300),
        resumeAt: null,
        claimedAt: null,
        claimToken: null,
        stepsExecuted: { increment: 1 },
      },
    });
    return written.count === 0 ? 'superseded' : 'failed';
  }

  private async releaseClaim(claim: ClaimedRun): Promise<void> {
    await this.prisma.automationRun
      .updateMany({ where: { id: claim.id, claimToken: claim.claimToken }, data: { claimedAt: null, claimToken: null } })
      .catch(() => undefined);
  }

  /**
   * Recovery sweep: re-enqueues every run that should be moving but is not —
   * a due WAITING run whose delayed job Redis lost, a RUNNING run whose first
   * job never made it out of a failed enqueue, and a run whose claim holder
   * crashed. Runs no step itself; safe to run concurrently.
   */
  public async sweep(now: Date = new Date()): Promise<AutomationSweepResult> {
    const leaseCutoff = new Date(now.getTime() - AUTOMATION_RUN_LEASE_MS);
    const due = await this.prisma.automationRun.findMany({
      where: {
        status: { in: ['RUNNING', 'WAITING'] },
        currentNodeId: { not: null },
        OR: [{ resumeAt: null }, { resumeAt: { lte: now } }],
        AND: [{ OR: [{ claimedAt: null }, { claimedAt: { lt: leaseCutoff } }] }],
      },
      select: { id: true, currentNodeId: true },
      orderBy: { startedAt: 'asc' },
      take: SWEEP_BATCH,
    });

    let enqueued = 0;
    let enqueueFailed = false;
    for (const run of due) {
      if (!run.currentNodeId) continue;
      if (!(await this.queue.enqueue(run.id, run.currentNodeId))) {
        enqueueFailed = true;
        break;
      }
      enqueued += 1;
    }
    if (enqueued > 0 || enqueueFailed) {
      this.logger.log(`Automation sweep: enqueued=${enqueued} enqueueFailed=${enqueueFailed}`);
    }
    return { enqueued, enqueueFailed };
  }

  /**
   * Cancels a workspace's runs that have not finished. Used by "cancel active
   * runs"; never deletes history.
   */
  public async cancelRuns(
    organizationId: string,
    companyId: string,
    automationId: string,
  ): Promise<number> {
    const result = await this.prisma.automationRun.updateMany({
      where: { organizationId, companyId, automationId, status: { in: ['RUNNING', 'WAITING'] } },
      data: {
        status: 'CANCELLED',
        completedAt: new Date(),
        currentNodeId: null,
        resumeAt: null,
        claimedAt: null,
        claimToken: null,
      },
    });
    return result.count;
  }
}
