import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@cloudvision/database';
import {
  outboundUsagePeriodEnd,
  outboundUsagePeriodStart,
  OUTBOUND_MESSAGE_LIMIT_REACHED,
  type AdminOutboundQuotaView,
  type OutboundMessageUsage,
  type OutboundQuotaAllowanceGrant,
  type QuotaAllowanceScope,
} from '@cloudvision/shared';
import { PrismaService } from '../prisma/prisma.service';

/**
 * The single place `Plan.monthlyOutboundMessageLimit` is enforced.
 *
 * **Reservation, not tallying.** Capacity is claimed when a send is
 * *admitted* — before the Meta call for a direct send, and before any
 * recipient is dispatched for a campaign — and recorded in
 * `outbound_message_usage_periods`. Message rows stay the record of what was
 * sent; this counter is the record of what was allowed. Counting Message rows
 * instead would make all-or-nothing campaign admission impossible (a
 * scheduled campaign's messages do not exist until dispatch, possibly days
 * later) and would force a race-prone count-then-insert.
 *
 * **Concurrency.** Every reservation is one conditional UPSERT that increments
 * only while the result still fits the plan:
 *
 *     ON CONFLICT (...) DO UPDATE SET reserved_count = reserved_count + N
 *     WHERE reserved_count + N <= limit
 *
 * PostgreSQL takes a row lock for the duration, so concurrent reservations
 * from any number of API instances serialize on that row. A reservation
 * either fits entirely or affects zero rows and is refused — there is no
 * read-then-write window and no partial reservation. This is the same
 * technique ApiUsagePeriod already uses for the public API's request
 * allowance.
 *
 * **The limit is never stored here.** It is computed on every check as
 *
 *     effectiveLimit = plan.monthlyOutboundMessageLimit + active admin allowance
 *
 * so a plan upgrade, a plan downgrade, or a SUPER_ADMIN granting or revoking
 * extra capacity all take effect on the very next send with no backfill and
 * without touching recorded usage. A workspace whose ceiling drops below what
 * it has already used simply has 0 remaining.
 *
 * **Month rollover** is implicit: the period start is part of the primary
 * key, so the first send of a new UTC month inserts a fresh row at 0. No
 * reset job exists or is needed.
 */
@Injectable()
export class OutboundMessageQuotaService {
  private readonly logger = new Logger(OutboundMessageQuotaService.name);

  public constructor(private readonly prisma: PrismaService) {}

  /**
   * Reserves `requested` outbound sends, or throws.
   *
   * Call as late as possible — after every validation that could reject the
   * send — so a rejected request never consumes allowance.
   */
  public async reserve(
    organizationId: string,
    companyId: string,
    requested = 1,
    now: Date = new Date(),
  ): Promise<void> {
    if (requested <= 0) return;

    const limit = await this.effectiveLimit(organizationId, companyId, now);
    if (limit === null) return; // No subscription/plan row — unlimited, as everywhere else.

    const periodStart = periodStartDate(now);
    const resetAt = outboundUsagePeriodEnd(now).toISOString();

    // The ON CONFLICT guard below only constrains the UPDATE branch. When no
    // row exists yet the INSERT applies unconditionally, so a request larger
    // than the whole monthly allowance has to be refused here — it can never
    // fit whatever the current usage is, which makes this check race-free
    // rather than a read-then-write.
    if (limit <= 0 || requested > limit) {
      const used = await this.currentUsed(organizationId, companyId, now);
      throw outboundLimitReached({
        limit,
        used,
        remaining: Math.max(0, limit - used),
        requested,
        resetAt,
      });
    }

    const rows = await this.prisma.$queryRaw<Array<{ reservedCount: number }>>(Prisma.sql`
      INSERT INTO "outbound_message_usage_periods"
        ("organization_id", "company_id", "period_start", "reserved_count", "updated_at")
      VALUES (${organizationId}::uuid, ${companyId}::uuid, ${periodStart}::date, ${requested}, NOW())
      ON CONFLICT ("organization_id", "company_id", "period_start")
      DO UPDATE SET
        "reserved_count" = "outbound_message_usage_periods"."reserved_count" + ${requested},
        "updated_at" = NOW()
      WHERE "outbound_message_usage_periods"."reserved_count" + ${requested} <= ${limit}
      RETURNING "reserved_count" AS "reservedCount"
    `);

    if (rows[0]) return;

    // Zero rows means the conditional UPDATE did not apply: this reservation
    // would have pushed the period past the plan. Re-read purely to report
    // accurate numbers in the error — the decision was already made
    // atomically above.
    const used = await this.currentUsed(organizationId, companyId, now);
    throw outboundLimitReached({
      limit,
      used,
      remaining: Math.max(0, limit - used),
      requested,
      resetAt,
    });
  }

  /**
   * Hands back capacity reserved for a send that was never admitted after all
   * — currently only the narrow case where the outbound row insert loses an
   * idempotency race immediately after reserving.
   *
   * Deliberately NOT called when Meta rejects a send: that send was admitted
   * and attempted, so it stays counted (see the class doc and
   * CampaignsService for the matching campaign behaviour). Floored at 0 so a
   * double release can never manufacture capacity.
   */
  public async release(
    organizationId: string,
    companyId: string,
    amount = 1,
    now: Date = new Date(),
  ): Promise<void> {
    if (amount <= 0) return;
    try {
      await this.prisma.$executeRaw(Prisma.sql`
        UPDATE "outbound_message_usage_periods"
           SET "reserved_count" = GREATEST(0, "reserved_count" - ${amount}), "updated_at" = NOW()
         WHERE "organization_id" = ${organizationId}::uuid
           AND "company_id" = ${companyId}::uuid
           AND "period_start" = ${periodStartDate(now)}::date
      `);
    } catch (error) {
      // Releasing is a best-effort compensation; failing it must never turn
      // an already-handled error into a 500 for the caller.
      this.logger.warn(
        `Could not release ${amount} outbound reservation(s) for ${companyId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  /** Current standing, for the usage indicator. Read-only. */
  public async usage(
    organizationId: string,
    companyId: string,
    now: Date = new Date(),
  ): Promise<OutboundMessageUsage> {
    const [planLimit, additionalAllowance, used] = await Promise.all([
      this.readPlanLimit(organizationId, companyId),
      this.activeAllowance(organizationId, companyId, now),
      this.currentUsed(organizationId, companyId, now),
    ]);
    const resetAt = outboundUsagePeriodEnd(now).toISOString();
    if (planLimit === null) {
      return { limit: null, used, remaining: null, resetAt, planLimit: null, additionalAllowance };
    }
    const limit = planLimit + additionalAllowance;
    return {
      limit,
      used,
      remaining: Math.max(0, limit - used),
      resetAt,
      planLimit,
      additionalAllowance,
    };
  }

  /**
   * plan base + active admin grants, or null when the workspace has no
   * subscription row at all (unlimited).
   *
   * Read immediately before the atomic reservation. A grant landing in that
   * instant means the send is measured against the slightly older, *lower*
   * ceiling — conservative by construction, so a concurrent grant can never
   * cause an overshoot.
   */
  public async effectiveLimit(
    organizationId: string,
    companyId: string,
    now: Date = new Date(),
  ): Promise<number | null> {
    const planLimit = await this.readPlanLimit(organizationId, companyId);
    if (planLimit === null) return null;
    return planLimit + (await this.activeAllowance(organizationId, companyId, now));
  }

  /**
   * Sum of this month's un-revoked grants: those scoped to this exact UTC
   * month, plus every persistent grant (periodStart null).
   */
  public async activeAllowance(
    organizationId: string,
    companyId: string,
    now: Date = new Date(),
  ): Promise<number> {
    const periodStart = outboundUsagePeriodStart(now);
    const result = await this.prisma.outboundQuotaAllowance.aggregate({
      _sum: { additionalMessages: true },
      where: {
        organizationId,
        companyId,
        revokedAt: null,
        OR: [{ periodStart }, { periodStart: null }],
      },
    });
    return result._sum.additionalMessages ?? 0;
  }

  private async currentUsed(organizationId: string, companyId: string, now: Date): Promise<number> {
    const row = await this.prisma.outboundMessageUsagePeriod.findUnique({
      where: {
        organizationId_companyId_periodStart: {
          organizationId,
          companyId,
          periodStart: outboundUsagePeriodStart(now),
        },
      },
      select: { reservedCount: true },
    });
    return row?.reservedCount ?? 0;
  }

  // --- SUPER_ADMIN only (reachable only behind SuperAdminGuard) -------------

  /**
   * Grants extra capacity on top of the plan. Never edits Plan, never edits
   * recorded usage — it only raises the ceiling the next reservation is
   * measured against, which is what makes "customer was blocked, admin adds
   * 500, customer can send immediately" work with no other moving parts.
   */
  public async grantAllowance(params: {
    /** Resolved to its organization here — a SUPER_ADMIN has no tenant context. */
    companyId: string;
    additionalMessages: number;
    reason: string;
    scope: QuotaAllowanceScope;
    grantedByUserId: string;
    now?: Date;
  }): Promise<{ grant: OutboundQuotaAllowanceGrant; organizationId: string; companyId: string }> {
    const now = params.now ?? new Date();
    if (!Number.isInteger(params.additionalMessages) || params.additionalMessages <= 0) {
      throw new BadRequestException('Extra messages must be a positive whole number.');
    }
    const company = await this.prisma.company.findUnique({
      where: { id: params.companyId },
      select: { id: true, organizationId: true },
    });
    if (!company) throw new NotFoundException('Workspace not found.');

    const row = await this.prisma.outboundQuotaAllowance.create({
      data: {
        organizationId: company.organizationId,
        companyId: company.id,
        // Month-scoped grants pin the current UTC period; persistent ones
        // leave it null and apply to every month until revoked.
        periodStart: params.scope === 'PERSISTENT' ? null : outboundUsagePeriodStart(now),
        additionalMessages: params.additionalMessages,
        reason: params.reason,
        grantedByUserId: params.grantedByUserId,
      },
      include: GRANT_INCLUDE,
    });
    return { grant: toGrant(row), organizationId: company.organizationId, companyId: company.id };
  }

  /** Withdraws a grant. The row is kept, so the audit trail stays complete. */
  public async revokeAllowance(
    allowanceId: string,
    revokedByUserId: string,
    revokeReason?: string,
  ): Promise<{ grant: OutboundQuotaAllowanceGrant; organizationId: string; companyId: string }> {
    const existing = await this.prisma.outboundQuotaAllowance.findUnique({
      where: { id: allowanceId },
    });
    if (!existing) throw new NotFoundException('Quota allowance not found.');

    // Idempotent: revoking an already-revoked grant is a no-op, not an error.
    if (!existing.revokedAt) {
      await this.prisma.outboundQuotaAllowance.update({
        where: { id: allowanceId },
        data: { revokedAt: new Date(), revokedByUserId, revokeReason: revokeReason ?? null },
      });
    }
    return {
      grant: toGrant(await this.requireGrant(allowanceId)),
      organizationId: existing.organizationId,
      companyId: existing.companyId,
    };
  }

  /** The admin panel's view of one workspace: usage plus its grant history. */
  public async adminView(
    companyId: string,
    now: Date = new Date(),
  ): Promise<AdminOutboundQuotaView> {
    const company = await this.prisma.company.findUnique({
      where: { id: companyId },
      select: {
        id: true,
        organizationId: true,
        name: true,
        subscription: { select: { plan: { select: { name: true } } } },
      },
    });
    if (!company) throw new NotFoundException('Workspace not found.');

    const [usage, grants] = await Promise.all([
      this.usage(company.organizationId, company.id, now),
      this.prisma.outboundQuotaAllowance.findMany({
        where: { organizationId: company.organizationId, companyId: company.id },
        orderBy: { grantedAt: 'desc' },
        take: 50,
        include: GRANT_INCLUDE,
      }),
    ]);

    return {
      organizationId: company.organizationId,
      companyId: company.id,
      companyName: company.name,
      planName: company.subscription?.plan.name ?? null,
      usage,
      grants: grants.map(toGrant),
    };
  }

  private requireGrant(id: string) {
    return this.prisma.outboundQuotaAllowance.findUniqueOrThrow({
      where: { id },
      include: GRANT_INCLUDE,
    });
  }

  private async readPlanLimit(organizationId: string, companyId: string): Promise<number | null> {
    const subscription = await this.prisma.workspaceSubscription.findUnique({
      where: { organizationId_companyId: { organizationId, companyId } },
      select: { plan: { select: { monthlyOutboundMessageLimit: true } } },
    });
    return subscription?.plan?.monthlyOutboundMessageLimit ?? null;
  }
}

const GRANT_INCLUDE = {
  grantedBy: { select: { displayName: true } },
  revokedBy: { select: { displayName: true } },
} as const;

type GrantRow = Prisma.OutboundQuotaAllowanceGetPayload<{ include: typeof GRANT_INCLUDE }>;

function toGrant(row: GrantRow): OutboundQuotaAllowanceGrant {
  return {
    id: row.id,
    additionalMessages: row.additionalMessages,
    reason: row.reason,
    scope: row.periodStart === null ? 'PERSISTENT' : 'CURRENT_MONTH',
    periodStart: row.periodStart ? row.periodStart.toISOString().slice(0, 10) : null,
    grantedByName: row.grantedBy.displayName,
    grantedAt: row.grantedAt.toISOString(),
    revokedAt: row.revokedAt?.toISOString() ?? null,
    revokedByName: row.revokedBy?.displayName ?? null,
    revokeReason: row.revokeReason,
    active: row.revokedAt === null,
  };
}

/** `YYYY-MM-DD` for the first day of the UTC month — the table's period key. */
function periodStartDate(now: Date): string {
  return outboundUsagePeriodStart(now).toISOString().slice(0, 10);
}

export function outboundLimitReached(details: {
  limit: number;
  used: number;
  remaining: number;
  requested: number;
  resetAt: string;
}): ForbiddenException {
  const { limit, used, remaining, requested, resetAt } = details;
  const message =
    requested === 1
      ? `Your plan allows ${limit.toLocaleString('en-US')} outbound messages per month and this workspace has used ${used.toLocaleString('en-US')} — the limit resets on ${resetAt.slice(0, 10)}.`
      : `Your plan has ${remaining.toLocaleString('en-US')} outbound messages remaining this month, but this campaign has ${requested.toLocaleString('en-US')} eligible recipients.`;
  return new ForbiddenException({
    statusCode: 403,
    code: OUTBOUND_MESSAGE_LIMIT_REACHED,
    message,
    details: { limit, used, remaining, requested, resetAt },
  });
}

/** True for the denial this service raises — lets callers pass it through untouched. */
export function isOutboundMessageLimitError(error: unknown): boolean {
  if (!(error instanceof ForbiddenException)) return false;
  const body = error.getResponse();
  return (
    typeof body === 'object' &&
    body !== null &&
    (body as { code?: unknown }).code === OUTBOUND_MESSAGE_LIMIT_REACHED
  );
}
