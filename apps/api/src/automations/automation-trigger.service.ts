import { randomUUID } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import type { Message, Prisma } from '@cloudvision/database';
import { findTriggerNode, matchesText, nextNodeId } from '@cloudvision/shared';
import { loadWorkspaceEntitlements } from '../entitlements/plan-entitlements';
import { parseStoredGraph } from './automation-graph';
import { AutomationQueueService } from './automation-queue.service';

export interface StagedAutomationRun {
  runId: string;
  /** The first executable node, or null when the trigger leads nowhere. */
  nodeId: string | null;
}

/**
 * Starts automation runs from inbound WhatsApp messages.
 *
 * Runs are staged inside the same transaction that writes the inbound
 * Message — the same transactional-outbox shape OutboundWebhookEventsService
 * uses — so a run exists if and only if its trigger message does. A Meta
 * retry rolls the whole transaction back on the duplicate-message
 * constraint, and the `(automationId, triggerMessageId)` unique index is the
 * second line of defence: the same message can never start an automation
 * twice, even via a replayed webhook event.
 *
 * Nothing here calls Meta, Redis or any customer endpoint: jobs are enqueued
 * only after the transaction commits, so a broken automation (or an
 * unreachable Redis) can never slow down or fail Meta webhook
 * acknowledgement.
 */
@Injectable()
export class AutomationTriggerService {
  private readonly logger = new Logger(AutomationTriggerService.name);

  public constructor(private readonly queue: AutomationQueueService) {}

  /**
   * Evaluates every ACTIVE automation of the message's workspace and stages a
   * run for each match. Call inside the inbound transaction; dispatch the
   * result after it commits.
   *
   * Never throws: a malformed graph, an unknown node type or any other
   * per-automation fault is logged and skipped, because inbound message
   * processing must not depend on automation correctness.
   */
  public async stageRunsForInboundMessage(
    tx: Prisma.TransactionClient,
    message: Pick<
      Message,
      'id' | 'organizationId' | 'companyId' | 'conversationId' | 'contactId' | 'direction' | 'body' | 'caption'
    >,
  ): Promise<StagedAutomationRun[]> {
    // Belt and braces: only an inbound message may start a run, so an
    // automation's own outbound send can never retrigger it (outbound
    // messages never reach this code path in the first place).
    if (message.direction !== 'INBOUND') return [];

    try {
      const { organizationId, companyId } = message;
      const automations = await tx.automation.findMany({
        where: { organizationId, companyId, status: 'ACTIVE', publishedVersionId: { not: null } },
        select: { id: true, name: true, publishedVersion: { select: { id: true, graphDefinition: true } } },
        orderBy: { createdAt: 'asc' },
      });
      if (automations.length === 0) return [];

      // Read in the same transaction: a workspace that is suspended, pending
      // approval, rejected or has no subscription at all runs no automations,
      // exactly like every other paid feature (plan-entitlements.ts).
      const entitlements = await loadWorkspaceEntitlements(tx, organizationId, companyId);
      if (!entitlements.inGoodStanding) return [];

      const text = message.body ?? message.caption ?? null;
      const staged: StagedAutomationRun[] = [];
      const rows: Prisma.AutomationRunCreateManyInput[] = [];

      for (const automation of automations) {
        const version = automation.publishedVersion;
        if (!version) continue;
        const graph = parseStoredGraph(version.graphDefinition);
        if (!graph) {
          this.logger.warn(`Automation ${automation.id} has an unreadable published graph; skipping it.`);
          continue;
        }
        const trigger = findTriggerNode(graph);
        if (!trigger || trigger.type !== 'TRIGGER_MESSAGE_RECEIVED') continue;
        if (!matchesText(text, trigger.config.operator, trigger.config.value, trigger.config.caseSensitive)) {
          continue;
        }

        const firstNode = nextNodeId(graph, trigger.id);
        const runId = randomUUID();
        rows.push({
          id: runId,
          automationId: automation.id,
          automationVersionId: version.id,
          organizationId,
          companyId,
          contactId: message.contactId,
          conversationId: message.conversationId,
          triggerMessageId: message.id,
          triggerText: text,
          // A trigger wired to nothing is a complete (empty) run rather than
          // a run stuck with no current node.
          status: firstNode ? 'RUNNING' : 'COMPLETED',
          currentNodeId: firstNode,
          completedAt: firstNode ? null : new Date(),
        });
        staged.push({ runId, nodeId: firstNode });
      }

      if (rows.length === 0) return [];

      // skipDuplicates, never a caught unique violation: in PostgreSQL a
      // failed statement aborts the surrounding transaction, which here would
      // roll back the inbound message itself.
      await tx.automationRun.createMany({ data: rows, skipDuplicates: true });

      // Only the rows this transaction actually inserted are dispatched; a
      // duplicate that was skipped belongs to an earlier delivery of the same
      // message and is already running or finished.
      const inserted = await tx.automationRun.findMany({
        where: { id: { in: staged.map((entry) => entry.runId) } },
        select: { id: true },
      });
      const insertedIds = new Set(inserted.map((row) => row.id));
      return staged.filter((entry) => insertedIds.has(entry.runId) && entry.nodeId !== null);
    } catch (error) {
      // Deliberately swallowed: inbound WhatsApp processing continues even if
      // automation evaluation fails entirely.
      this.logger.error(
        `Automation trigger evaluation failed for message ${message.id}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return [];
    }
  }

  /** Enqueues staged runs. Call only after the staging transaction committed. Never throws. */
  public async dispatch(staged: readonly StagedAutomationRun[]): Promise<void> {
    for (const entry of staged) {
      if (!entry.nodeId) continue;
      if (!(await this.queue.enqueue(entry.runId, entry.nodeId))) {
        // Redis is likely down; the recovery sweep picks up every run whose
        // first step was never enqueued.
        this.logger.warn(`Stopped enqueueing ${staged.length} automation runs early; the sweep will recover them.`);
        return;
      }
    }
  }
}
