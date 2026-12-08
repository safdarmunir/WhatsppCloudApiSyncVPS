import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { Prisma, type Campaign, type CampaignRecipient, type Contact } from '@cloudvision/database';
import type { WhatsAppVariableMapping } from '@cloudvision/shared';
import { OutboundWebhookEventsService } from '../outbound-webhooks/outbound-webhook-events.service';
import { PrismaService } from '../prisma/prisma.service';
import { WhatsAppConnectionService } from '../whatsapp/whatsapp-connection.service';
import {
  META_GRAPH_CLIENT,
  MetaApiError,
  isRetryableMetaError,
  type MetaGraphClient,
} from '../whatsapp/meta-graph-client';
import { CampaignSettingsService } from './campaign-settings.service';
import { CampaignTickScheduler } from './campaign-tick-scheduler.service';
import { resolveWhatsAppVariables } from './campaign-message-builder';

const TICK_INTERVAL_SECONDS = 5;
const TICK_DELAY_MS = TICK_INTERVAL_SECONDS * 1000;

/**
 * How long a claim on a recipient stays valid. A worker that dies mid-send
 * leaves its rows in SENDING; after this window they become re-claimable, so
 * a crash costs a delay rather than a permanently stuck campaign.
 *
 * Sized well above the worst-case single send (Meta's own 15s timeout plus
 * retries) so a *live* worker's claim never expires underneath it — that
 * would be the one way this design could double-send.
 */
export const CLAIM_LEASE_MS = 5 * 60 * 1000;

/**
 * Hard ceiling on how many times one recipient may be claimed.
 *
 * This is what bounds the ambiguous case: a worker that crashes *after* Meta
 * accepted a send but *before* the row was updated leaves a row we cannot
 * classify. Re-claiming it risks a duplicate message; never re-claiming it
 * strands the campaign. We re-claim a bounded number of times and then fail
 * the row for human review, so the blast radius is at most
 * MAX_SEND_ATTEMPTS-1 duplicates for genuinely crashed sends, instead of an
 * unbounded loop.
 */
export const MAX_SEND_ATTEMPTS = 3;

/** Campaign statuses from which a tick is allowed to do work. */
const DISPATCHABLE_STATUSES = ['SCHEDULED', 'QUEUED', 'RUNNING'] as const;

function getHeaderFormat(components: unknown): string | null {
  if (!Array.isArray(components)) return null;
  const header = (components as Array<{ type?: string; format?: string }>).find(
    (component) => component?.type?.toUpperCase() === 'HEADER',
  );
  return header?.format?.toUpperCase() ?? null;
}

/** Strips any text header the mapping produced and prepends a media header instead — a template's header is one or the other, never both. */
function applyHeaderMedia(components: unknown[], mediaFormat: string, mediaUrl: string): unknown[] {
  const withoutHeader = components.filter(
    (component) => (component as { type?: string })?.type !== 'header',
  );
  const mediaType = mediaFormat.toLowerCase();
  return [{ type: 'header', parameters: [{ type: mediaType, [mediaType]: { link: mediaUrl } }] }, ...withoutHeader];
}

/** Truncates and never leaks internal exception detail — same convention as Message.safeErrorMessage. */
function toSafeErrorMessage(error: unknown, fallback: string): string {
  const message = error instanceof MetaApiError ? error.message : error instanceof Error ? error.message : fallback;
  return message.slice(0, 300);
}

type ClaimedRecipient = CampaignRecipient & { contact: Contact };

/**
 * The one method that both apps/worker's real tick job AND tests call
 * directly. Each tick sends one rate-limited batch, then either re-enqueues
 * itself or marks the campaign COMPLETED.
 *
 * ## Concurrency model (Phase 2)
 *
 * Two independent mechanisms, each sufficient on its own for a different
 * failure mode:
 *
 * 1. **Dispatch generation (`Campaign.dispatchRunId`)** fences whole chains.
 *    Every action that starts dispatch mints a new generation; a tick
 *    carrying a stale one returns immediately without sending or
 *    rescheduling. This is what makes pause→resume, unschedule→reschedule
 *    and retry-while-running structurally unable to run two chains.
 *
 * 2. **Recipient claim (`SELECT … FOR UPDATE SKIP LOCKED` + `SENDING`)**
 *    fences individual rows. Even if two ticks somehow ran at once, the
 *    database hands each recipient to exactly one of them.
 *
 * Neither relies on in-memory state, so both survive a process restart.
 */
@Injectable()
export class CampaignDispatchService {
  private readonly logger = new Logger(CampaignDispatchService.name);

  public constructor(
    private readonly prisma: PrismaService,
    private readonly whatsAppConnectionService: WhatsAppConnectionService,
    @Inject(META_GRAPH_CLIENT) private readonly metaClient: MetaGraphClient,
    private readonly campaignSettingsService: CampaignSettingsService,
    private readonly campaignTickScheduler: CampaignTickScheduler,
    private readonly outboundEvents: OutboundWebhookEventsService,
  ) {}

  /**
   * @param dispatchRunId generation this tick belongs to. Omitted only by
   *   legacy callers/tests that predate generation fencing, in which case the
   *   campaign's current generation is adopted (never bypassed).
   */
  public async processTick(campaignId: string, dispatchRunId?: string, sequence = 0): Promise<void> {
    const campaign = await this.prisma.campaign.findUnique({ where: { id: campaignId } });
    if (!campaign) return;

    // Authoritative state is always re-read from the database at the top of
    // every tick — never carried over from the job payload or a previous
    // iteration. PAUSED/CANCELLED/COMPLETED/FAILED/DRAFT are terminal for
    // this chain: no work, and critically no reschedule, so the chain stops.
    if (!DISPATCHABLE_STATUSES.includes(campaign.status as (typeof DISPATCHABLE_STATUSES)[number])) {
      return;
    }
    // Email campaigns were removed — no new EMAIL campaign can reach this
    // point, but a pre-existing one might still be SCHEDULED/QUEUED/RUNNING.
    if (campaign.channel !== 'WHATSAPP') {
      return;
    }

    // Generation fence. A tick from a superseded chain (the campaign was
    // paused and resumed, unscheduled and rescheduled, retried, or recovered
    // by the sweeper) dies here without sending or rescheduling.
    const activeRunId = campaign.dispatchRunId;
    if (dispatchRunId && activeRunId && dispatchRunId !== activeRunId) {
      this.logger.log(
        `Campaign ${campaign.id}: ignoring tick from superseded dispatch run ${dispatchRunId}.`,
      );
      return;
    }
    // Adopt the campaign's generation when the caller did not supply one, and
    // mint one when the campaign has none yet (a campaign started before this
    // field existed).
    const runId = activeRunId ?? dispatchRunId ?? randomUUID();

    const startedAt = campaign.startedAt ?? new Date();
    // Single conditional write that both promotes the campaign to RUNNING and
    // stamps the liveness heartbeat. Conditioned on the status set we
    // validated above, so a pause/cancel that lands between the read and this
    // write wins the race and the tick stops.
    const promoted = await this.prisma.campaign.updateMany({
      where: {
        id: campaign.id,
        status: { in: [...DISPATCHABLE_STATUSES] },
        ...(activeRunId ? { dispatchRunId: activeRunId } : {}),
      },
      data: {
        status: 'RUNNING',
        startedAt,
        dispatchRunId: runId,
        lastTickAt: new Date(),
        // This run's tick evidently exists — it is running.
        dispatchEnqueueFailedAt: null,
      },
    });
    if (promoted.count === 0) {
      this.logger.log(`Campaign ${campaign.id}: state changed during tick start — stopping this chain.`);
      return;
    }

    const settings = await this.campaignSettingsService.get(campaign.organizationId, campaign.companyId);
    const ratePerMinute = campaign.sendRatePerMinute ?? settings.defaultWhatsappSendRatePerMinute;
    const batchSize = Math.max(1, Math.round((ratePerMinute * TICK_INTERVAL_SECONDS) / 60));

    const batch = await this.claimBatch(campaign, batchSize);

    if (batch.length === 0) {
      await this.completeIfDrained(campaign, runId);
      return;
    }

    await this.sendWhatsAppBatch(campaign, batch, settings.retryFailedMessages ? settings.maxRetryAttempts : 0);

    // Re-read state before continuing the chain: the batch above can take
    // seconds, and the campaign may have been paused or cancelled meanwhile.
    const after = await this.prisma.campaign.findUnique({
      where: { id: campaign.id },
      select: { status: true, dispatchRunId: true },
    });
    if (!after || after.status !== 'RUNNING' || after.dispatchRunId !== runId) {
      this.logger.log(`Campaign ${campaign.id}: not rescheduling — campaign is no longer this chain's to drive.`);
      return;
    }

    const remaining = await this.prisma.campaignRecipient.count({
      where: {
        organizationId: campaign.organizationId,
        companyId: campaign.companyId,
        campaignId: campaign.id,
        status: { in: ['QUEUED', 'SENDING'] },
      },
    });

    if (remaining > 0) {
      // Throws CampaignTickEnqueueError (503 to the worker) if the next tick
      // cannot be queued: the job then fails visibly and BullMQ retries it,
      // and the durable marker lets the recovery sweeper restart the chain.
      await this.campaignTickScheduler.schedule({
        campaignId: campaign.id,
        dispatchRunId: runId,
        sequence: sequence + 1,
        delayMs: TICK_DELAY_MS,
      });
    } else {
      await this.completeIfDrained(campaign, runId);
    }
  }

  /**
   * Atomically claims up to `limit` recipients for this worker.
   *
   * `FOR UPDATE SKIP LOCKED` is the canonical Postgres work-queue primitive:
   * concurrent claimers take disjoint row sets instead of blocking on each
   * other, and no row can be handed to two workers. The UPDATE flips them to
   * SENDING and stamps a claim token in the same statement, so the claim is
   * durable before any Meta call happens.
   *
   * Eligible rows are QUEUED, or SENDING whose lease has expired (the worker
   * that held them died) and that still have attempts left. Rows already
   * SENT/DELIVERED/READ/FAILED are never selected — that is the guarantee
   * that a successful send is never repeated by a concurrent worker.
   *
   * Every predicate is tenant-scoped on (organization_id, company_id,
   * campaign_id); the values come from the Campaign row loaded by id, never
   * from a request.
   */
  private async claimBatch(campaign: Campaign, limit: number): Promise<ClaimedRecipient[]> {
    const claimToken = randomUUID();
    const leaseCutoff = new Date(Date.now() - CLAIM_LEASE_MS);

    const claimedRows = await this.prisma.$queryRaw<Array<{ id: string }>>(Prisma.sql`
      UPDATE "campaign_recipients" AS r
         SET "status" = 'SENDING'::"CampaignRecipientStatus",
             "claimed_at" = NOW(),
             "claim_token" = ${claimToken}::uuid,
             "attempt_count" = r."attempt_count" + 1
       WHERE r."id" IN (
             SELECT c."id"
               FROM "campaign_recipients" AS c
              WHERE c."organization_id" = ${campaign.organizationId}::uuid
                AND c."company_id" = ${campaign.companyId}::uuid
                AND c."campaign_id" = ${campaign.id}::uuid
                AND c."attempt_count" < ${MAX_SEND_ATTEMPTS}
                AND (
                      c."status" = 'QUEUED'::"CampaignRecipientStatus"
                   OR (c."status" = 'SENDING'::"CampaignRecipientStatus"
                       AND c."claimed_at" IS NOT NULL
                       AND c."claimed_at" < ${leaseCutoff})
                )
              ORDER BY c."queued_at" ASC
              LIMIT ${limit}
                FOR UPDATE SKIP LOCKED
             )
      RETURNING r."id"
    `);

    if (claimedRows.length === 0) return [];

    // Re-read through Prisma so callers get fully-typed rows with the contact
    // relation. Scoped by claim token so this can only ever return rows this
    // call actually won.
    return this.prisma.campaignRecipient.findMany({
      where: {
        organizationId: campaign.organizationId,
        companyId: campaign.companyId,
        campaignId: campaign.id,
        claimToken,
      },
      include: { contact: true },
      orderBy: { queuedAt: 'asc' },
    });
  }

  /**
   * Marks the campaign COMPLETED only when nothing is left to do. Guarded by
   * the generation and by a fresh count, so a chain that has been superseded
   * cannot complete a campaign another chain is still driving.
   */
  private async completeIfDrained(campaign: Campaign, runId: string): Promise<void> {
    const outstanding = await this.prisma.campaignRecipient.count({
      where: {
        organizationId: campaign.organizationId,
        companyId: campaign.companyId,
        campaignId: campaign.id,
        status: { in: ['QUEUED', 'SENDING'] },
      },
    });
    if (outstanding > 0) {
      // Rows are still claimed by a live worker (or by a lease that has not
      // expired yet). Keep the chain alive rather than declaring completion.
      await this.campaignTickScheduler.schedule({
        campaignId: campaign.id,
        dispatchRunId: runId,
        sequence: Date.now(),
        delayMs: TICK_DELAY_MS,
      });
      return;
    }

    await this.prisma.campaign.updateMany({
      where: { id: campaign.id, status: 'RUNNING', dispatchRunId: runId },
      data: { status: 'COMPLETED', completedAt: new Date(), dispatchRunId: null },
    });
  }

  private async sendWhatsAppBatch(
    campaign: Campaign,
    batch: ClaimedRecipient[],
    maxRetryAttempts: number,
  ): Promise<void> {
    let connection: { connection: { id: string; phoneNumberId: string | null }; accessToken: string };
    let template: { name: string; language: string; components: unknown; status: string } | null;
    try {
      connection = await this.whatsAppConnectionService.getConnectionWithDecryptedToken(
        campaign.organizationId,
        campaign.companyId,
      );
      template = campaign.templateId
        ? await this.prisma.whatsAppTemplate.findUnique({ where: { id: campaign.templateId } })
        : null;
    } catch (error) {
      this.logger.warn(`Campaign ${campaign.id}: no usable WhatsApp connection — failing this batch (${String(error)}).`);
      await this.failRecipients(campaign, batch, 'No WhatsApp connection is available for this workspace.');
      return;
    }

    if (!connection.connection.phoneNumberId || !template || template.status !== 'APPROVED') {
      await this.failRecipients(campaign, batch, 'The connection or template is no longer valid for this campaign.');
      return;
    }

    const headerFormat = getHeaderFormat(template.components);
    const mapping = campaign.variableMapping as unknown as WhatsAppVariableMapping | null;

    for (const recipient of batch) {
      let lastError: unknown;
      let sent = false;

      for (let attempt = 0; attempt <= maxRetryAttempts && !sent; attempt += 1) {
        try {
          let components = resolveWhatsAppVariables(mapping, recipient.contact) ?? [];
          if (campaign.headerMediaUrl && headerFormat && headerFormat !== 'TEXT') {
            components = applyHeaderMedia(components, headerFormat, campaign.headerMediaUrl);
          }

          const result = await this.metaClient.sendTemplateMessage(
            connection.connection.phoneNumberId!,
            connection.accessToken,
            { to: recipient.contact.waId, templateName: template.name, language: template.language, components },
          );

          await this.recordWhatsAppSuccess(campaign, recipient, template.name, result.metaMessageId, connection.connection.id);
          sent = true;
        } catch (error) {
          lastError = error;
          // Only a transient failure is worth an immediate in-batch retry.
          // A permanent one (bad number, unapproved template, revoked token)
          // will fail identically every time, so retrying it just burns Meta
          // quota and delays every other recipient in the batch.
          if (!isRetryableMetaError(error)) break;
        }
      }

      if (!sent) {
        await this.settleFailure(campaign, recipient, lastError);
      }
    }
  }

  /**
   * Records a successful send. The five writes are wrapped in one
   * transaction so a crash cannot leave a Message row without the matching
   * recipient transition (the exact split that previously caused a re-send).
   *
   * The Meta call itself is deliberately *outside* this transaction: an
   * external HTTP call cannot participate in a database transaction, and
   * holding one open across a network round trip would pin a connection for
   * the duration. See the class doc for what remains ambiguous.
   */
  private async recordWhatsAppSuccess(
    campaign: Campaign,
    recipient: ClaimedRecipient,
    templateName: string,
    metaMessageId: string,
    connectionId: string,
  ): Promise<void> {
    const { organizationId, companyId } = campaign;
    const contact = recipient.contact;
    const now = new Date();

    const outboundDeliveryIds = await this.prisma.$transaction(async (tx) => {
      const conversation = await tx.conversation.upsert({
        where: { organizationId_companyId_contactId: { organizationId, companyId, contactId: contact.id } },
        update: { archivedAt: null, archivedByUserId: null },
        create: { organizationId, companyId, connectionId, contactId: contact.id },
      });

      const created = await tx.message.create({
        data: {
          organizationId,
          companyId,
          conversationId: conversation.id,
          contactId: contact.id,
          templateId: campaign.templateId,
          direction: 'OUTBOUND',
          type: 'TEMPLATE',
          status: 'SENT',
          source: 'CAMPAIGN',
          body: `[Campaign: ${campaign.name}] Template: ${templateName}`,
          metaMessageId,
          sentAt: now,
          clientRequestId: randomUUID(),
        },
      });
      await tx.conversation.update({ where: { id: conversation.id }, data: { lastMessageAt: now } });
      await tx.contact.update({ where: { id: contact.id }, data: { lastMessageAt: now, lastContactedAt: now } });

      // Conditioned on the claim token: if this worker's lease expired and
      // another worker re-claimed the row, that other worker now owns the
      // outcome and this stale write must not clobber it.
      await tx.campaignRecipient.updateMany({
        where: { id: recipient.id, claimToken: recipient.claimToken },
        data: { status: 'SENT', metaMessageId, sentAt: now, claimedAt: null, claimToken: null },
      });

      return (await this.outboundEvents.stageMessageEvent(tx, 'message.sent', created)).deliveryIds;
    });
    await this.outboundEvents.dispatch(outboundDeliveryIds);
  }

  /**
   * Settles a recipient the batch could not send.
   *
   * A retryable error releases the claim back to QUEUED so a later tick can
   * try again (bounded by MAX_SEND_ATTEMPTS, which the claim query enforces).
   * A permanent error goes straight to FAILED — retrying it would never
   * succeed. Either way the row leaves SENDING, so nothing waits for a lease
   * to expire in the normal case.
   */
  private async settleFailure(
    campaign: Campaign,
    recipient: ClaimedRecipient,
    error: unknown,
  ): Promise<void> {
    const reason = toSafeErrorMessage(error, 'Meta rejected this message.');
    const retryable = isRetryableMetaError(error);
    const attemptsLeft = recipient.attemptCount < MAX_SEND_ATTEMPTS;

    if (retryable && attemptsLeft) {
      const released = await this.prisma.campaignRecipient.updateMany({
        where: { id: recipient.id, claimToken: recipient.claimToken },
        data: { status: 'QUEUED', claimedAt: null, claimToken: null, failureReason: reason },
      });
      if (released.count > 0) {
        this.logger.warn(
          `Campaign ${campaign.id}: recipient ${recipient.id} released for retry (attempt ${recipient.attemptCount}/${MAX_SEND_ATTEMPTS}): ${reason}`,
        );
      }
      return;
    }

    const failureReason = retryable
      ? `Gave up after ${MAX_SEND_ATTEMPTS} attempts. Last error: ${reason}`.slice(0, 300)
      : reason;
    await this.prisma.campaignRecipient.updateMany({
      where: { id: recipient.id, claimToken: recipient.claimToken },
      data: {
        status: 'FAILED',
        failureReason,
        failedAt: new Date(),
        claimedAt: null,
        claimToken: null,
      },
    });
  }

  private async failRecipients(
    campaign: Campaign,
    batch: ClaimedRecipient[],
    reason: string,
  ): Promise<void> {
    // Tenant-scoped as well as id-scoped: the ids come from a tenant-scoped
    // claim, but the predicate states the invariant rather than relying on it.
    await this.prisma.campaignRecipient.updateMany({
      where: {
        organizationId: campaign.organizationId,
        companyId: campaign.companyId,
        campaignId: campaign.id,
        id: { in: batch.map((recipient) => recipient.id) },
      },
      data: {
        status: 'FAILED',
        failureReason: reason,
        failedAt: new Date(),
        claimedAt: null,
        claimToken: null,
      },
    });
  }
}
