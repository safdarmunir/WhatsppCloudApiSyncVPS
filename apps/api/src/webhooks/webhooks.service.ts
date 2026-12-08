import { randomUUID } from 'node:crypto';
import { BadRequestException, ForbiddenException, Injectable, Logger, UnauthorizedException } from '@nestjs/common';
import { Prisma, type CampaignRecipientStatus, type MessageStatus, type WhatsAppConnection } from '@cloudvision/database';
import { digestWebhookPayload, verifyMetaWebhookSignature } from '@cloudvision/shared';
import { PrismaService } from '../prisma/prisma.service';
import { WebhookQueueService } from './webhook-queue.service';
import {
  MESSAGE_EVENT_FOR_STATUS,
  OutboundWebhookEventsService,
} from '../outbound-webhooks/outbound-webhook-events.service';
import {
  AutomationTriggerService,
  type StagedAutomationRun,
} from '../automations/automation-trigger.service';
import { AiTriggerService, type StagedAiResponse } from '../ai/ai-trigger.service';
import { loadEnv } from '../env';
import { mapTemplateStatus } from '../templates/template-status';
import {
  extractAccountUpdateEvents,
  extractChanges,
  extractInboundAudioMedia,
  extractInboundBody,
  extractInboundImageMedia,
  extractPhoneNumberId,
  extractTemplateStatusUpdateEvents,
  timestampToDate,
  type MetaWebhookMessage,
  type MetaWebhookStatus,
  type MetaWebhookValue,
} from './webhook-payload';

const STATUS_RANK: Record<MessageStatus, number> = {
  RECEIVED: 0,
  PENDING: 0,
  SENT: 1,
  DELIVERED: 2,
  READ: 3,
  FAILED: 4,
};

/**
 * Only the five states a WhatsApp send can ever reach through this webhook
 * (OPENED/CLICKED/BOUNCED/UNSUBSCRIBED are Email-only and never arrive
 * here) — same forward-only-rank idea as STATUS_RANK above, scoped to
 * CampaignRecipientStatus instead of MessageStatus.
 */
const RECIPIENT_STATUS_RANK: Partial<Record<CampaignRecipientStatus, number>> = {
  QUEUED: 0,
  SENT: 1,
  DELIVERED: 2,
  READ: 3,
  FAILED: 4,
};

function mapMetaStatus(status: string | undefined): MessageStatus | null {
  switch (status) {
    case 'sent':
      return 'SENT';
    case 'delivered':
      return 'DELIVERED';
    case 'read':
      return 'READ';
    case 'failed':
      return 'FAILED';
    default:
      return null;
  }
}

function mapMetaStatusToRecipientStatus(status: string | undefined): CampaignRecipientStatus | null {
  switch (status) {
    case 'sent':
      return 'SENT';
    case 'delivered':
      return 'DELIVERED';
    case 'read':
      return 'READ';
    case 'failed':
      return 'FAILED';
    default:
      return null;
  }
}

export interface IngestResult {
  status: 'accepted' | 'duplicate';
}

export interface WebhookRecoverySweepResult {
  /** Events handed to the processing queue this sweep. */
  enqueued: number;
  /**
   * Of `enqueued`, how many were RECEIVED/PROCESSING events that had gone
   * unclaimed or whose claim expired, rather than FAILED events due a retry.
   */
  stranded: number;
  /** Stranded PROCESSING events whose attempt budget was already spent. */
  abandoned: number;
  /**
   * True if an enqueue failed and the sweep stopped early. Nothing is lost —
   * every remaining event is still selected by the next sweep.
   */
  enqueueFailed: boolean;
}

/**
 * Outcome of one queued processing job, as returned to the worker.
 * `skipped` means the event was not claimable: already PROCESSED or
 * ABANDONED, held by a live claim, a FAILED event not yet due, out of
 * attempts, or missing.
 */
export type WebhookJobOutcome = 'processed' | 'failed' | 'abandoned' | 'superseded' | 'skipped';

/**
 * Total processing attempts (claims) allowed per event. After this the event
 * becomes ABANDONED — visible for inspection rather than retried forever.
 */
export const WEBHOOK_MAX_ATTEMPTS = 5;

/**
 * How long a PROCESSING claim is honoured before it is presumed abandoned
 * (its holder crashed) and may be re-claimed. Processing is database-only —
 * no Meta call — and normally takes milliseconds, so this is deliberately
 * generous: re-claiming a claim that is merely slow is still safe (every
 * write is idempotent and terminal writes are fenced by claim token), just
 * wasteful.
 */
export const WEBHOOK_PROCESSING_LEASE_MS = 5 * 60_000;

/**
 * How old an unclaimed RECEIVED event must be before the sweep enqueues it
 * again. Ingest enqueues every new event itself, so a RECEIVED row older than
 * this means its job was lost (enqueue failed, API died before enqueueing,
 * Redis lost data) or is still waiting behind a backlog — re-enqueueing is a
 * no-op in the latter case because the job id is deterministic. Short,
 * because a stranded row may be an inbound customer message.
 */
export const WEBHOOK_RECEIVED_STALE_MS = 60_000;

interface ClaimedWebhookEvent {
  id: string;
  claimToken: string;
  /** Attempt number of this claim (already incremented). */
  attemptCount: number;
  payload: unknown;
  metaPhoneNumberId: string | null;
}

/**
 * Bounds one recovery sweep. The sweep only enqueues ids (no payload is
 * loaded, no business logic runs), so this can be far larger than a batch of
 * inline processing could be.
 */
const WEBHOOK_SWEEP_BATCH = 500;

/**
 * Backoff before the next replay attempt, indexed by attempts made so far:
 * 1m, 5m, 15m, 1h. Long enough that a dependency outage gets time to end,
 * short enough that a real inbound customer message is not delayed a day.
 */
function webhookBackoffMs(attemptsSoFar: number): number {
  const schedule = [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000];
  return schedule[Math.min(attemptsSoFar, schedule.length) - 1] ?? 60_000;
}

/**
 * Prisma filter for events a processing job would be able to claim — the
 * same predicate claimEvent's UPDATE enforces, kept alongside it. Used only
 * to decide what to *enqueue*; the claim itself remains the authority, so a
 * row that changes between this read and the job running is harmless.
 *
 * `receivedBefore` restricts RECEIVED rows by age (the sweep); null accepts
 * any RECEIVED row (a Meta retry of an event whose job may have been lost).
 */
function claimableWhere(now: Date, receivedBefore: Date | null): Prisma.MetaWebhookEventWhereInput {
  const leaseCutoff = new Date(now.getTime() - WEBHOOK_PROCESSING_LEASE_MS);
  return {
    attemptCount: { lt: WEBHOOK_MAX_ATTEMPTS },
    OR: [
      { status: 'FAILED', nextAttemptAt: { not: null, lte: now } },
      receivedBefore ? { status: 'RECEIVED', receivedAt: { lte: receivedBefore } } : { status: 'RECEIVED' },
      { status: 'PROCESSING', claimedAt: { not: null, lt: leaseCutoff } },
    ],
  };
}

@Injectable()
export class WebhooksService {
  private readonly logger = new Logger(WebhooksService.name);

  public constructor(
    private readonly prisma: PrismaService,
    private readonly webhookQueue: WebhookQueueService,
    private readonly outboundEvents: OutboundWebhookEventsService,
    private readonly automationTriggers: AutomationTriggerService,
    private readonly aiTriggers: AiTriggerService,
  ) {}

  /**
   * The one-time GET handshake Meta performs when a webhook callback URL is
   * registered. Checked against a single platform-level token — never a
   * per-tenant scan (see docs/AUDIT_AND_BUILD_PLAN.md §8).
   */
  public verifyChallenge(mode: string | undefined, token: string | undefined, challenge: string | undefined): string {
    const env = loadEnv();
    if (
      mode !== 'subscribe' ||
      !env.META_WEBHOOK_VERIFY_TOKEN ||
      !token ||
      token !== env.META_WEBHOOK_VERIFY_TOKEN ||
      !challenge
    ) {
      throw new ForbiddenException('Webhook verification failed.');
    }
    return challenge;
  }

  /**
   * The Meta webhook POST. Does only what must happen before acknowledging
   * Meta: verify the signature, durably store the raw event keyed by a
   * content digest, and make sure processing is scheduled. It never runs
   * inbox/contact/status/template logic — that happens in apps/worker's
   * `meta-webhook-processing` consumer, via processQueuedEvent.
   *
   * Responses:
   * - bad signature → 401, nothing stored or enqueued;
   * - database insert/lookup fails → 5xx, so Meta retries: we hold no
   *   durable copy, and Meta's retry is the only one that exists;
   * - stored, but the enqueue failed or timed out → 200. The row is durable
   *   and RECEIVED, which the recovery sweep enqueues once Redis is back.
   *   A 5xx here would only buy a redundant copy from Meta, and during a
   *   long Redis outage would turn every delivery into an error — which
   *   risks Meta flagging or disabling the subscription — while the durable
   *   copy we already hold is what actually gets processed.
   *
   * A repeat delivery (digest already stored) is scheduled according to the
   * stored state: RECEIVED (its job may have been lost), a FAILED event whose
   * backoff has elapsed, or PROCESSING with an expired claim are enqueued;
   * PROCESSED, ABANDONED, a live claim, or a FAILED event not yet due are
   * acknowledged without enqueueing anything. Enqueueing is never
   * processing: the job still has to win the database claim.
   */
  public async ingest(rawBody: Buffer, signatureHeader: string | undefined): Promise<IngestResult> {
    const env = loadEnv();
    if (!env.META_APP_SECRET || !verifyMetaWebhookSignature(rawBody, signatureHeader, env.META_APP_SECRET)) {
      throw new UnauthorizedException('Invalid webhook signature.');
    }

    let payload: unknown;
    try {
      payload = JSON.parse(rawBody.toString('utf8'));
    } catch {
      throw new BadRequestException('Malformed JSON payload.');
    }

    const eventDigest = digestWebhookPayload(rawBody);
    const metaPhoneNumberId = extractPhoneNumberId(payload);

    let eventIdToEnqueue: string | null;
    let duplicate = false;
    try {
      const event = await this.prisma.metaWebhookEvent.create({
        data: {
          eventDigest,
          metaPhoneNumberId,
          payload: payload as Prisma.InputJsonValue,
        },
        select: { id: true },
      });
      eventIdToEnqueue = event.id;
    } catch (error) {
      if (!(error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002')) {
        throw error;
      }
      // Already durably stored — a Meta retry, or a concurrent duplicate
      // delivery. Only re-schedule it if a job could actually claim it.
      duplicate = true;
      const schedulable = await this.prisma.metaWebhookEvent.findFirst({
        where: { eventDigest, ...claimableWhere(new Date(), null) },
        select: { id: true },
      });
      eventIdToEnqueue = schedulable?.id ?? null;
    }

    if (eventIdToEnqueue) {
      // Never throws and is time-bounded; a failure leaves the row
      // recoverable by the sweep (see WebhookQueueService.enqueue).
      await this.webhookQueue.enqueue(eventIdToEnqueue);
    }

    return { status: duplicate ? 'duplicate' : 'accepted' };
  }

  /**
   * Runs one queued processing job: claim the event, process its stored
   * payload, record the outcome. Called only from the worker-authenticated
   * internal endpoint (WebhooksInternalController), which apps/worker's
   * `meta-webhook-processing` consumer calls — the single execution
   * authority for webhook business logic.
   *
   * Safe to call any number of times for the same event, concurrently:
   * duplicate jobs, a BullMQ re-delivery, or two workers racing all reach
   * claimEvent, and only one claim can win. Everything a job needs is loaded
   * from PostgreSQL by id; nothing is trusted from Redis beyond the id.
   *
   * Throws only if the claim itself cannot run (database unreachable). No
   * claim was taken in that case, so no attempt is consumed; the worker's
   * delivery retry or the recovery sweep tries again.
   */
  public async processQueuedEvent(webhookEventId: string, now: Date = new Date()): Promise<WebhookJobOutcome> {
    const claim = await this.claimEvent(webhookEventId, now);
    if (!claim) return 'skipped';
    return this.attemptProcessing(claim);
  }

  /**
   * Atomically claims one webhook event for processing, or returns null if
   * it is not currently claimable.
   *
   * A single conditional UPDATE is the claim, the same primitive as
   * CampaignDispatchService.claimBatch: under READ COMMITTED a concurrent
   * claimer blocks on the row, then re-evaluates this WHERE against the
   * winner's committed version (now PROCESSING with a fresh claimed_at) and
   * matches nothing. Exactly one of any number of concurrent jobs for the
   * same event proceeds. BullMQ job-id deduplication is only an optimisation
   * on top of this.
   *
   * The stored payload is returned by the same statement, so the claimant
   * processes exactly the row it claimed.
   *
   * Claimable means, with attempts left (mirrored by claimableWhere):
   * - RECEIVED — stored but never claimed, at any age.
   * - FAILED whose backoff has elapsed (range comparison, not equality — see
   *   the microsecond-precision note in enqueueRecoverableEvents).
   * - PROCESSING whose lease has expired — its holder crashed.
   *
   * PROCESSED and ABANDONED are never claimable, so a processed event is
   * never reprocessed and an abandoned one stays put until an operator
   * requeues it.
   */
  private async claimEvent(webhookEventId: string, now: Date): Promise<ClaimedWebhookEvent | null> {
    const claimToken = randomUUID();
    const leaseCutoff = new Date(now.getTime() - WEBHOOK_PROCESSING_LEASE_MS);

    // claimed_at is stamped from `now`, the same clock the lease cutoff is
    // computed from — never the database's NOW(). Mixing the two would let
    // app/database clock skew (or a sweep run with an injected `now`) make a
    // live claim look expired and hand the event to a second processor.
    const rows = await this.prisma.$queryRaw<
      Array<{ id: string; attemptCount: number; payload: unknown; metaPhoneNumberId: string | null }>
    >(Prisma.sql`
      UPDATE "meta_webhook_events" AS e
         SET "status" = 'PROCESSING'::"MetaWebhookEventStatus",
             "claimed_at" = ${now},
             "claim_token" = ${claimToken}::uuid,
             "attempt_count" = e."attempt_count" + 1,
             "last_attempt_at" = ${now},
             "next_attempt_at" = NULL
       WHERE e."id" = ${webhookEventId}::uuid
         AND e."attempt_count" < ${WEBHOOK_MAX_ATTEMPTS}
         AND (
               e."status" = 'RECEIVED'::"MetaWebhookEventStatus"
            OR (e."status" = 'FAILED'::"MetaWebhookEventStatus"
                AND e."next_attempt_at" IS NOT NULL
                AND e."next_attempt_at" <= ${now})
            OR (e."status" = 'PROCESSING'::"MetaWebhookEventStatus"
                AND e."claimed_at" IS NOT NULL
                AND e."claimed_at" < ${leaseCutoff})
         )
      RETURNING e."id",
                e."attempt_count" AS "attemptCount",
                e."payload",
                e."meta_phone_number_id" AS "metaPhoneNumberId"
    `);

    const row = rows[0];
    return row
      ? {
          id: row.id,
          claimToken,
          attemptCount: Number(row.attemptCount),
          payload: row.payload,
          metaPhoneNumberId: row.metaPhoneNumberId,
        }
      : null;
  }

  /**
   * Runs one processing attempt for an event this caller has claimed, and
   * records the outcome durably.
   *
   * On failure the event is scheduled for a later retry (FAILED +
   * next_attempt_at, which the recovery sweep enqueues once due) rather than
   * abandoned. This database state is the only business retry policy — the
   * job itself still completes, so BullMQ does not retry it as well.
   *
   * Every terminal write is conditioned on this claim's token. If the lease
   * expired and another processor re-claimed the event, this attempt's
   * outcome is discarded rather than overwriting the new owner's. If the
   * outcome cannot be recorded at all (e.g. the same database outage that
   * failed processing), the row simply stays PROCESSING and the sweep
   * recovers it once the lease expires — it is never stranded.
   */
  private async attemptProcessing(
    claim: ClaimedWebhookEvent,
  ): Promise<'processed' | 'failed' | 'abandoned' | 'superseded'> {
    try {
      await this.processEvent(claim.id, claim.payload, claim.metaPhoneNumberId);
      return await this.markProcessed(claim);
    } catch (error) {
      try {
        return await this.recordFailure(claim, error);
      } catch (recordError) {
        this.logger.error(
          `Webhook event ${claim.id} outcome could not be recorded; it will be recovered after its processing lease expires: ${
            recordError instanceof Error ? recordError.message.slice(0, 300) : 'unknown error'
          }`,
        );
        return 'failed';
      }
    }
  }

  private async markProcessed(claim: ClaimedWebhookEvent): Promise<'processed' | 'superseded'> {
    const completed = await this.prisma.metaWebhookEvent.updateMany({
      where: { id: claim.id, status: 'PROCESSING', claimToken: claim.claimToken },
      data: {
        status: 'PROCESSED',
        processedAt: new Date(),
        nextAttemptAt: null,
        safeErrorMessage: null,
        claimedAt: null,
        claimToken: null,
      },
    });
    if (completed.count === 0) {
      this.logger.warn(`Webhook event ${claim.id} was re-claimed before this attempt finished; outcome discarded.`);
      return 'superseded';
    }
    return 'processed';
  }

  private async recordFailure(
    claim: ClaimedWebhookEvent,
    error: unknown,
  ): Promise<'failed' | 'abandoned' | 'superseded'> {
    const safeMessage = error instanceof Error ? error.message.slice(0, 300) : 'Processing failed.';
    const attemptsSoFar = claim.attemptCount;
    const exhausted = attemptsSoFar >= WEBHOOK_MAX_ATTEMPTS;
    const failedAt = new Date();

    const recorded = await this.prisma.metaWebhookEvent.updateMany({
      where: { id: claim.id, status: 'PROCESSING', claimToken: claim.claimToken },
      data: {
        // ABANDONED is a distinct, queryable terminal state so an event
        // that will never be retried again is visible to an operator
        // rather than hidden among retryable failures.
        status: exhausted ? 'ABANDONED' : 'FAILED',
        safeErrorMessage: safeMessage,
        nextAttemptAt: exhausted ? null : new Date(failedAt.getTime() + webhookBackoffMs(attemptsSoFar)),
        claimedAt: null,
        claimToken: null,
      },
    });
    if (recorded.count === 0) {
      this.logger.warn(`Webhook event ${claim.id} was re-claimed before this attempt failed; outcome discarded.`);
      return 'superseded';
    }

    if (exhausted) {
      this.logger.error(
        `Webhook event ${claim.id} abandoned after ${attemptsSoFar} attempts: ${safeMessage}`,
      );
    } else {
      this.logger.warn(
        `Webhook event ${claim.id} failed (attempt ${attemptsSoFar}/${WEBHOOK_MAX_ATTEMPTS}), will retry: ${safeMessage}`,
      );
    }
    return exhausted ? 'abandoned' : 'failed';
  }

  /**
   * Recovery sweep: finds durable events that need a processing job and
   * enqueues them. It runs no business logic itself — the queue consumer is
   * the only thing that processes events. Covers:
   * - FAILED events whose backoff has elapsed;
   * - RECEIVED events unclaimed for longer than WEBHOOK_RECEIVED_STALE_MS
   *   (their job was lost or never created);
   * - PROCESSING events whose claim is older than WEBHOOK_PROCESSING_LEASE_MS
   *   (the processor died before recording an outcome).
   *
   * PROCESSED, ABANDONED, live claims, not-yet-due FAILED events and events
   * out of attempts are never enqueued. A stranded PROCESSING event that has
   * already used its whole attempt budget is ABANDONED here instead, so a
   * payload that crashes its processor every time cannot be re-claimed
   * forever.
   *
   * Safe to run concurrently, and to enqueue something that is already
   * queued: the deterministic job id collapses duplicates, and the database
   * claim decides who processes. If an enqueue fails the sweep stops early;
   * nothing is marked or lost, so the next sweep selects the same rows.
   */
  public async enqueueRecoverableEvents(now: Date = new Date()): Promise<WebhookRecoverySweepResult> {
    const leaseCutoff = new Date(now.getTime() - WEBHOOK_PROCESSING_LEASE_MS);
    const receivedCutoff = new Date(now.getTime() - WEBHOOK_RECEIVED_STALE_MS);

    // Exhausted and still stranded: its last attempt crashed rather than
    // failed, so recordFailure never ran to abandon it. Conditional on the
    // same lease predicate claimEvent uses, so a live claim is never touched.
    const exhaustedStranded = await this.prisma.metaWebhookEvent.updateMany({
      where: {
        status: 'PROCESSING',
        claimedAt: { not: null, lt: leaseCutoff },
        attemptCount: { gte: WEBHOOK_MAX_ATTEMPTS },
      },
      data: {
        status: 'ABANDONED',
        safeErrorMessage: `Processing did not complete within its lease on the final attempt (${WEBHOOK_MAX_ATTEMPTS}/${WEBHOOK_MAX_ATTEMPTS}).`,
        nextAttemptAt: null,
        claimedAt: null,
        claimToken: null,
      },
    });
    if (exhaustedStranded.count > 0) {
      this.logger.error(
        `Webhook recovery sweep abandoned ${exhaustedStranded.count} event(s) whose final attempt never completed.`,
      );
    }

    // Timestamps are compared by range, never by equality with a value read
    // back. Postgres stores TIMESTAMPTZ(6) at microsecond precision while a
    // JS Date carries only milliseconds, so a row whose timestamp was written
    // by SQL rather than by Prisma (the Phase 2 migration backfills
    // `next_attempt_at = NOW()`) reads back truncated and could never equal
    // its stored value.
    const due = await this.prisma.metaWebhookEvent.findMany({
      where: claimableWhere(now, receivedCutoff),
      select: { id: true, status: true },
      orderBy: { receivedAt: 'asc' },
      take: WEBHOOK_SWEEP_BATCH,
    });

    let enqueued = 0;
    let stranded = 0;
    let enqueueFailed = false;

    for (const event of due) {
      if (!(await this.webhookQueue.enqueue(event.id))) {
        // Redis is likely unavailable: stop rather than wait out the enqueue
        // timeout once per row. Every remaining row is still selected next time.
        enqueueFailed = true;
        break;
      }
      enqueued += 1;
      if (event.status !== 'FAILED') stranded += 1;
    }

    if (enqueued > 0 || exhaustedStranded.count > 0 || enqueueFailed) {
      this.logger.log(
        `Webhook recovery sweep: enqueued=${enqueued} stranded=${stranded} abandoned=${exhaustedStranded.count} enqueueFailed=${enqueueFailed}`,
      );
    }
    return { enqueued, stranded, abandoned: exhaustedStranded.count, enqueueFailed };
  }

  private async processEvent(
    eventId: string,
    payload: unknown,
    metaPhoneNumberId: string | null,
  ): Promise<void> {
    // account_update changes (e.g. PARTNER_ADDED, the Meta-hosted Embedded
    // Signup completion signal) carry no phone_number_id at all — handled
    // independently of the phone-number-scoped path below.
    await this.processAccountUpdateEvents(eventId, payload);
    // message_template_status_update changes are also WABA-scoped, not
    // phone-number-scoped — a template's approval status is per-WABA, not
    // per-number.
    await this.processTemplateStatusUpdateEvents(eventId, payload);

    if (!metaPhoneNumberId) return;

    const connection = await this.prisma.whatsAppConnection.findUnique({
      where: { phoneNumberId: metaPhoneNumberId },
    });
    if (!connection) return;

    await this.prisma.metaWebhookEvent.update({
      where: { id: eventId },
      data: { organizationId: connection.organizationId, companyId: connection.companyId },
    });

    for (const change of extractChanges(payload)) {
      const value: MetaWebhookValue | undefined = change.value;
      if (!value) continue;
      for (const message of value.messages ?? []) {
        await this.processInboundMessage(connection, value, message);
      }
      for (const status of value.statuses ?? []) {
        await this.processStatusUpdate(connection, status);
      }
    }

    await this.prisma.whatsAppConnection.update({
      where: { id: connection.id },
      data: { lastWebhookAt: new Date() },
    });
  }

  /**
   * The documented completion signal for the Meta-hosted Embedded Signup
   * link: Meta reports `PARTNER_ADDED` here once a customer grants this
   * platform partner access to their WABA. This webhook alone cannot
   * reliably identify which CloudVision workspace initiated onboarding —
   * the hosted link carries no per-tenant state — so it is a best-effort
   * reconciliation only (bumps `lastWebhookAt` on an already-matching
   * connection). The authoritative completion path is the frontend-driven
   * call to `WhatsAppConnectionService.completeHostedEmbeddedSignup`, which
   * independently verifies WABA access with Meta before storing anything.
   */
  private async processAccountUpdateEvents(eventId: string, payload: unknown): Promise<void> {
    const accountUpdates = extractAccountUpdateEvents(payload);
    for (const update of accountUpdates) {
      if (update.event !== 'PARTNER_ADDED' || !update.wabaId) continue;

      const connection = await this.prisma.whatsAppConnection.findFirst({
        where: { wabaId: update.wabaId },
      });
      if (!connection) continue;

      await this.prisma.metaWebhookEvent.update({
        where: { id: eventId },
        data: { organizationId: connection.organizationId, companyId: connection.companyId },
      });
      await this.prisma.whatsAppConnection.update({
        where: { id: connection.id },
        data: { lastWebhookAt: new Date() },
      });
    }
  }

  /**
   * Meta's authoritative signal that a template moved to
   * APPROVED/REJECTED/PAUSED/DISABLED (or back to PENDING) — this is what
   * makes a newly-approved template automatically show up as sendable (in
   * Templates and in the Campaigns builder, which both just read
   * WhatsAppTemplate.status via GET /templates) without anyone manually
   * re-syncing. Matches the connection by `wabaId` (from the entry, not the
   * change value — see extractTemplateStatusUpdateEvents), then the
   * template row by `metaTemplateId`, falling back to name+language for a
   * template whose id we don't have on file yet (defensive, mirrors sync's
   * own tolerant style).
   */
  private async processTemplateStatusUpdateEvents(eventId: string, payload: unknown): Promise<void> {
    const updates = extractTemplateStatusUpdateEvents(payload);
    for (const update of updates) {
      if (!update.wabaId) continue;

      const connection = await this.prisma.whatsAppConnection.findFirst({
        where: { wabaId: update.wabaId },
      });
      if (!connection) continue;

      let template = update.metaTemplateId
        ? await this.prisma.whatsAppTemplate.findFirst({
            where: {
              organizationId: connection.organizationId,
              companyId: connection.companyId,
              metaTemplateId: update.metaTemplateId,
            },
          })
        : null;
      if (!template && update.name && update.language) {
        template = await this.prisma.whatsAppTemplate.findUnique({
          where: {
            organizationId_companyId_name_language: {
              organizationId: connection.organizationId,
              companyId: connection.companyId,
              name: update.name,
              language: update.language,
            },
          },
        });
      }
      if (!template) continue;

      await this.prisma.whatsAppTemplate.update({
        where: { id: template.id },
        data: {
          status: mapTemplateStatus(update.event),
          statusReason: update.reason ?? null,
          lastSyncedAt: new Date(),
        },
      });

      await this.prisma.metaWebhookEvent.update({
        where: { id: eventId },
        data: { organizationId: connection.organizationId, companyId: connection.companyId },
      });
      await this.prisma.whatsAppConnection.update({
        where: { id: connection.id },
        data: { lastWebhookAt: new Date() },
      });
    }
  }

  private async processInboundMessage(
    connection: WhatsAppConnection,
    value: MetaWebhookValue,
    message: MetaWebhookMessage,
  ): Promise<void> {
    const waId = message.from;
    if (!waId || !message.id) return;

    const { organizationId, companyId } = connection;
    const displayName = value.contacts?.find((c) => c.wa_id === waId)?.profile?.name;

    const receivedAt = timestampToDate(message.timestamp);
    const imageMedia = extractInboundImageMedia(message);
    const audioMedia = extractInboundAudioMedia(message);

    // All five writes commit together or not at all (audit M-02). Previously
    // they were independent, so a failure partway through could leave a
    // conversation un-archived and its counters bumped for a message that was
    // never stored — or a stored message whose conversation still showed the
    // old lastMessageAt.
    //
    // No Meta call happens inside this transaction: everything needed was
    // extracted from the already-received payload above, so the transaction
    // stays short and never waits on the network.
    let outboundDeliveryIds: string[] = [];
    let stagedAutomationRuns: StagedAutomationRun[] = [];
    let stagedAiResponse: StagedAiResponse | null = null;
    try {
      outboundDeliveryIds = await this.prisma.$transaction(async (tx) => {
        // Deliberately NOT routed through ContactQuotaService. Plan
        // `contactLimit` governs what a workspace may reach out to, never
        // what may reach it: a customer messaging the business must always
        // land, so a brand-new inbound contact is created even when the
        // workspace is at or over its limit, and the message, conversation
        // and the rest of webhook processing continue normally. That means
        // inbound traffic can carry a workspace past `contactLimit`, which
        // is the intended trade-off.
        const contact = await tx.contact.upsert({
          where: { organizationId_companyId_waId: { organizationId, companyId, waId } },
          update: displayName ? { displayName } : {},
          create: { organizationId, companyId, waId, displayName: displayName ?? null },
        });

        const conversation = await tx.conversation.upsert({
          where: { organizationId_companyId_contactId: { organizationId, companyId, contactId: contact.id } },
          // A new inbound message always brings the conversation back into the
          // active Inbox, even if it had been archived.
          update: { archivedAt: null, archivedByUserId: null },
          create: { organizationId, companyId, connectionId: connection.id, contactId: contact.id },
        });

        // The unique (organizationId, companyId, metaMessageId) index is still
        // the authority on duplicates. Raising here rolls the whole
        // transaction back, which is exactly right for a Meta retry: the
        // original delivery already applied every one of these effects, so
        // re-applying them would double-count unreadCount.
        const created = await tx.message.create({
          data: {
            organizationId,
            companyId,
            conversationId: conversation.id,
            contactId: contact.id,
            direction: 'INBOUND',
            type: message.type === 'text' ? 'TEXT' : imageMedia ? 'IMAGE' : audioMedia ? 'AUDIO' : 'UNKNOWN',
            status: 'RECEIVED',
            metaMessageId: message.id,
            body: imageMedia || audioMedia ? null : extractInboundBody(message),
            mediaId: imageMedia?.mediaId ?? audioMedia?.mediaId ?? null,
            mimeType: imageMedia?.mimeType ?? audioMedia?.mimeType ?? null,
            caption: imageMedia?.caption ?? audioMedia?.caption ?? null,
            createdAt: receivedAt,
          },
        });

        // A real customer message is the one thing that reopens a thread: a
        // RESOLVED conversation becomes OPEN again, and a PENDING one (which
        // means "waiting on the customer") is now waiting on the team. Only
        // this path does it — delivery and read callbacks update the message
        // row alone, so a receipt can never reopen or reorder a conversation.
        await tx.conversation.update({
          where: { id: conversation.id },
          data: {
            lastInboundAt: receivedAt,
            lastMessageAt: receivedAt,
            unreadCount: { increment: 1 },
            status: 'OPEN',
            ...(conversation.status === 'OPEN' ? {} : { statusChangedAt: receivedAt }),
          },
        });
        await tx.contact.update({
          where: { id: contact.id },
          data: { lastMessageAt: receivedAt },
        });

        // Staged in this same transaction: the event exists exactly when the
        // message does, and a Meta retry that hits the duplicate below rolls
        // it back together with everything else.
        const staged = await this.outboundEvents.stageMessageEvent(tx, 'message.received', created);
        // Automation runs are staged the same way, and for the same reason: a
        // run exists exactly when its trigger message does. The call never
        // throws (see AutomationTriggerService), so a broken automation
        // cannot fail inbound processing, and nothing is enqueued until after
        // this transaction commits.
        stagedAutomationRuns = await this.automationTriggers.stageRunsForInboundMessage(tx, created);
        // Evaluated independently of automations: neither feature depends on
        // the other, and neither can fail this transaction (both swallow
        // their own faults).
        stagedAiResponse = await this.aiTriggers.stageForInboundMessage(tx, created);
        return staged.deliveryIds;
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        // Duplicate inbound message (Meta retry) — already recorded, and the
        // transaction rolled back cleanly. A benign no-op, not a failure:
        // returning normally keeps the event PROCESSED rather than queuing it
        // for a replay that would only hit the same constraint.
        return;
      }
      throw error;
    }
    // Only after commit, and never an HTTP call to the customer endpoint here.
    await this.outboundEvents.dispatch(outboundDeliveryIds);
    // Same rule for automations: enqueue after commit, never inside the
    // transaction, so Meta's acknowledgement never waits on Redis.
    await this.automationTriggers.dispatch(stagedAutomationRuns);
    // Same rule again: enqueued only after commit, so Meta's acknowledgement
    // never waits on an AI provider.
    await this.aiTriggers.dispatch(stagedAiResponse);
  }

  private async processStatusUpdate(
    connection: WhatsAppConnection,
    status: MetaWebhookStatus,
  ): Promise<void> {
    if (!status.id) return;
    const { organizationId, companyId } = connection;
    const timestamp = timestampToDate(status.timestamp);
    const errorTitle = status.errors?.[0]?.title ? String(status.errors[0]!.title).slice(0, 300) : undefined;

    const message = await this.prisma.message.findUnique({
      where: { organizationId_companyId_metaMessageId: { organizationId, companyId, metaMessageId: status.id } },
    });
    if (message) {
      const newStatus = mapMetaStatus(status.status);
      // Forward-only transition — an out-of-order/duplicate delivery can
      // never regress e.g. READ back to DELIVERED.
      if (newStatus && STATUS_RANK[newStatus] >= STATUS_RANK[message.status]) {
        const data: Prisma.MessageUpdateInput = { status: newStatus };
        if (newStatus === 'SENT') data.sentAt = timestamp;
        if (newStatus === 'DELIVERED') data.deliveredAt = timestamp;
        if (newStatus === 'READ') data.readAt = timestamp;
        if (newStatus === 'FAILED') {
          data.failedAt = timestamp;
          if (errorTitle) data.safeErrorMessage = errorTitle;
        }
        // An actual transition emits its message.* event atomically with the
        // update; a repeat of the current status only refreshes timestamps.
        // The event's idempotency key (type + message id) collapses a
        // duplicate or racing emission of the same transition.
        const eventType = newStatus !== message.status ? MESSAGE_EVENT_FOR_STATUS[newStatus] : undefined;
        if (eventType) {
          await this.outboundEvents.updateMessageAndEmit(eventType, (tx) =>
            tx.message.update({ where: { id: message.id }, data }),
          );
        } else {
          await this.prisma.message.update({ where: { id: message.id }, data });
        }
      }
    }

    // Mirror the same status onto a matching CampaignRecipient, if this
    // send originated from a campaign (see CampaignDispatchService, which
    // sets CampaignRecipient.metaMessageId to the same wamid). Independent
    // of the Message lookup above — a bulk campaign send always creates
    // both, but this must not silently no-op if one is ever missing.
    const recipient = await this.prisma.campaignRecipient.findFirst({
      where: { organizationId, companyId, metaMessageId: status.id },
    });
    if (recipient) {
      const newRecipientStatus = mapMetaStatusToRecipientStatus(status.status);
      const currentRank = RECIPIENT_STATUS_RANK[recipient.status] ?? -1;
      const newRank = newRecipientStatus ? RECIPIENT_STATUS_RANK[newRecipientStatus] : undefined;
      if (newRecipientStatus && newRank !== undefined && newRank >= currentRank) {
        const data: Prisma.CampaignRecipientUpdateInput = { status: newRecipientStatus };
        if (newRecipientStatus === 'SENT') data.sentAt = timestamp;
        if (newRecipientStatus === 'DELIVERED') data.deliveredAt = timestamp;
        if (newRecipientStatus === 'READ') data.readAt = timestamp;
        if (newRecipientStatus === 'FAILED') {
          data.failedAt = timestamp;
          if (errorTitle) data.failureReason = errorTitle;
        }
        await this.prisma.campaignRecipient.update({ where: { id: recipient.id }, data });
      }
    }
  }
}
