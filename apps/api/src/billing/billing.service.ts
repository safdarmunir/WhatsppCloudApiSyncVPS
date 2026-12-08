import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, type PaymentSubmission, type Plan, type User } from '@cloudvision/database';
import {
  priceForCycle,
  RECEIPT_ALLOWED_MIME_TYPES,
  RECEIPT_MAX_BYTES,
  type AdminPaymentSubmissionRow,
  type BillingOverview,
  type BillingState,
  type ManualPaymentInstructions,
  type PaymentSubmissionSummary,
  type SubmitPaymentProofInput,
} from '@cloudvision/shared';
import { PrismaService } from '../prisma/prisma.service';
import { OnboardingService } from '../onboarding/onboarding.service';
import { OutboundMessageQuotaService } from '../entitlements/outbound-message-quota.service';
import { isEntitledSubscriptionStatus } from '../entitlements/plan-entitlements';
import { InjectManualPaymentInstructions } from './manual-payment.config';

export interface ReceiptUpload {
  buffer: Buffer;
  mimeType: string;
  originalName: string;
}

/** A reviewed submission plus the workspace it belongs to, for admin auditing. */
export interface ReviewedSubmission {
  submission: PaymentSubmissionSummary;
  organizationId: string;
  companyId: string;
}

export interface SubmitProofParams {
  organizationId: string;
  companyId: string;
  submittedByUserId: string;
  input: SubmitPaymentProofInput;
  receipt: ReceiptUpload;
}

type SubmissionWithRefs = PaymentSubmission & {
  plan: Plan;
  submittedBy: Pick<User, 'displayName' | 'email'>;
  reviewedBy: Pick<User, 'displayName'> | null;
};

const SUBMISSION_INCLUDE = {
  plan: true,
  submittedBy: { select: { displayName: true, email: true } },
  reviewedBy: { select: { displayName: true } },
} as const;

/**
 * Manual payment verification — the whole of it.
 *
 * There is no payment gateway. A customer chooses a plan, pays out of band,
 * and uploads a receipt; a SUPER_ADMIN approves or rejects it. Two rules
 * hold everywhere below:
 *
 *  1. **A customer can never activate their own workspace.** Every write a
 *     customer can reach only ever creates a PENDING PaymentSubmission.
 *     WorkspaceSubscription.status is moved to ACTIVE in exactly one place,
 *     `approveSubmission`, which is reachable only behind SuperAdminGuard.
 *  2. **Tenant scoping is by composite key, never by id alone.** Customer
 *     reads use (organizationId, companyId, id), so another workspace's
 *     submission id is indistinguishable from one that does not exist.
 */
@Injectable()
export class BillingService {
  public constructor(
    private readonly prisma: PrismaService,
    private readonly onboardingService: OnboardingService,
    private readonly outboundQuota: OutboundMessageQuotaService,
    @InjectManualPaymentInstructions()
    private readonly instructions: ManualPaymentInstructions,
  ) {}

  /** Everything the customer's Subscription page renders, in one read. */
  public async getOverview(organizationId: string, companyId: string): Promise<BillingOverview> {
    const [subscription, latest, connection, outboundMessages] = await Promise.all([
      this.prisma.workspaceSubscription.findUnique({
        where: { organizationId_companyId: { organizationId, companyId } },
        include: { plan: true },
      }),
      this.prisma.paymentSubmission.findFirst({
        where: { organizationId, companyId },
        orderBy: { submittedAt: 'desc' },
        include: SUBMISSION_INCLUDE,
      }),
      this.prisma.whatsAppConnection.findUnique({
        where: { organizationId_companyId: { organizationId, companyId } },
        select: { status: true },
      }),
      this.outboundQuota.usage(organizationId, companyId),
    ]);

    const state = deriveBillingState(subscription?.status ?? null, latest?.status ?? null);

    return {
      state,
      // One definition of "may use the product", shared with the public API
      // and webhook guards. PAST_DUE is a payment grace state, not a
      // suspension, so it is entitled here even though `state` is not
      // ACTIVE — the customer keeps working while they settle up.
      entitled: isEntitledSubscriptionStatus(subscription?.status ?? null),
      subscriptionStatus: subscription?.status ?? null,
      planCode: subscription?.plan.code ?? null,
      planName: subscription?.plan.name ?? null,
      latestSubmission: latest ? toSummary(latest) : null,
      // A pending proof blocks another; an active workspace has nothing to
      // pay for. Everything else (no plan, unpaid, rejected) may submit.
      canSubmitProof: state !== 'PENDING_VERIFICATION' && state !== 'ACTIVE',
      instructions: this.instructions,
      whatsappConnected: connection?.status === 'CONNECTED',
      outboundMessages,
    };
  }

  /**
   * Records a customer's payment proof. Always lands PENDING — this method
   * has no path that activates anything.
   *
   * The amount is recomputed from the Plan row rather than taken from the
   * request, so a tampered client cannot record a different figure than the
   * plan actually costs.
   */
  public async submitProof(params: SubmitProofParams): Promise<PaymentSubmissionSummary> {
    const { organizationId, companyId, submittedByUserId, input, receipt } = params;

    assertReceiptAcceptable(receipt);

    const plan = await this.prisma.plan.findUnique({ where: { code: input.planCode } });
    if (!plan || !plan.isActive) {
      throw new NotFoundException('Unknown or inactive plan.');
    }

    const subscription = await this.prisma.workspaceSubscription.findUnique({
      where: { organizationId_companyId: { organizationId, companyId } },
    });
    if (subscription?.status === 'ACTIVE') {
      throw new ConflictException('This workspace already has an active subscription.');
    }

    const amount = priceForCycle(
      { monthlyPrice: plan.monthlyPrice.toString(), yearlyPrice: plan.yearlyPrice.toString() },
      input.billingCycle,
    );

    try {
      const created = await this.prisma.$transaction(async (tx) => {
        // Keep the workspace's chosen plan in step with what they are paying
        // for, so an admin approving this submission and the customer's own
        // screen never disagree. Status stays PENDING_APPROVAL — selecting a
        // plan has never granted access and still does not.
        await tx.workspaceSubscription.upsert({
          where: { organizationId_companyId: { organizationId, companyId } },
          update: {
            planId: plan.id,
            status: 'PENDING_APPROVAL',
            rejectionReason: null,
            rejectedAt: null,
            changedByUserId: submittedByUserId,
          },
          create: {
            organizationId,
            companyId,
            planId: plan.id,
            status: 'PENDING_APPROVAL',
            changedByUserId: submittedByUserId,
          },
        });

        return tx.paymentSubmission.create({
          data: {
            organizationId,
            companyId,
            planId: plan.id,
            amount,
            currency: plan.currency,
            billingCycle: input.billingCycle,
            method: input.method,
            referenceId: input.referenceId,
            note: input.note ?? null,
            status: 'PENDING',
            receiptData: receipt.buffer,
            receiptMimeType: receipt.mimeType,
            receiptFilename: safeFilename(receipt.originalName),
            receiptBytes: receipt.buffer.byteLength,
            submittedByUserId,
          },
          include: SUBMISSION_INCLUDE,
        });
      });

      await this.onboardingService.recomputeStep(organizationId, companyId);
      return toSummary(created);
    } catch (error) {
      // The partial unique index (one PENDING row per workspace) is the real
      // guard against a double submission — two concurrent uploads race past
      // any application-level check.
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new ConflictException(
          'A payment proof for this workspace is already awaiting verification.',
        );
      }
      throw error;
    }
  }

  /**
   * Receipt bytes for a submission this workspace owns. Scoped by the
   * composite key, so another tenant's id simply does not resolve.
   */
  public async getReceiptForWorkspace(
    organizationId: string,
    companyId: string,
    submissionId: string,
  ): Promise<{ data: Buffer; mimeType: string; filename: string }> {
    const row = await this.prisma.paymentSubmission.findUnique({
      where: { organizationId_companyId_id: { organizationId, companyId, id: submissionId } },
      select: { receiptData: true, receiptMimeType: true, receiptFilename: true },
    });
    if (!row) throw new NotFoundException('Payment proof not found.');
    return {
      data: Buffer.from(row.receiptData),
      mimeType: row.receiptMimeType,
      filename: row.receiptFilename,
    };
  }

  /** The workspace's own payment history, newest first. */
  public async listForWorkspace(
    organizationId: string,
    companyId: string,
  ): Promise<PaymentSubmissionSummary[]> {
    const rows = await this.prisma.paymentSubmission.findMany({
      where: { organizationId, companyId },
      orderBy: { submittedAt: 'desc' },
      include: SUBMISSION_INCLUDE,
      take: 50,
    });
    return rows.map(toSummary);
  }

  // --- SUPER_ADMIN only (reachable only behind SuperAdminGuard) -------------

  public async listForAdmin(query: {
    status?: 'PENDING' | 'APPROVED' | 'REJECTED';
    page: number;
    pageSize: number;
  }): Promise<{
    submissions: AdminPaymentSubmissionRow[];
    total: number;
    page: number;
    pageSize: number;
  }> {
    const where: Prisma.PaymentSubmissionWhereInput = query.status ? { status: query.status } : {};
    const [rows, total] = await Promise.all([
      this.prisma.paymentSubmission.findMany({
        where,
        // Pending first, then newest — a reviewer's queue, not a log.
        orderBy: [{ status: 'asc' }, { submittedAt: 'desc' }],
        skip: (query.page - 1) * query.pageSize,
        take: query.pageSize,
        include: {
          ...SUBMISSION_INCLUDE,
          company: {
            select: {
              name: true,
              organization: { select: { name: true } },
              subscription: { select: { status: true } },
            },
          },
        },
      }),
      this.prisma.paymentSubmission.count({ where }),
    ]);

    return {
      submissions: rows.map((row) => ({
        ...toSummary(row),
        organizationId: row.organizationId,
        companyId: row.companyId,
        organizationName: row.company.organization.name,
        companyName: row.company.name,
        submittedByEmail: row.submittedBy.email,
        subscriptionStatus: row.company.subscription?.status ?? null,
      })),
      total,
      page: query.page,
      pageSize: query.pageSize,
    };
  }

  public async getReceiptForAdmin(
    submissionId: string,
  ): Promise<{ data: Buffer; mimeType: string; filename: string }> {
    const row = await this.prisma.paymentSubmission.findUnique({
      where: { id: submissionId },
      select: { receiptData: true, receiptMimeType: true, receiptFilename: true },
    });
    if (!row) throw new NotFoundException('Payment proof not found.');
    return {
      data: Buffer.from(row.receiptData),
      mimeType: row.receiptMimeType,
      filename: row.receiptFilename,
    };
  }

  /**
   * The one place a workspace becomes ACTIVE from a payment.
   *
   * Idempotent: approving an already-approved submission returns the same
   * result instead of double-activating or throwing, so a double-clicked
   * admin button is harmless.
   */
  public async approveSubmission(
    submissionId: string,
    reviewedByUserId: string,
  ): Promise<ReviewedSubmission> {
    const existing = await this.prisma.paymentSubmission.findUnique({
      where: { id: submissionId },
      include: SUBMISSION_INCLUDE,
    });
    if (!existing) throw new NotFoundException('Payment proof not found.');
    if (existing.status === 'APPROVED') return toReviewed(existing);
    if (existing.status === 'REJECTED') {
      throw new ConflictException(
        'This payment was already rejected. Ask the customer to submit a new proof.',
      );
    }

    const now = new Date();
    const updated = await this.prisma.$transaction(async (tx) => {
      const submission = await tx.paymentSubmission.update({
        where: { id: submissionId },
        data: { status: 'APPROVED', reviewedAt: now, reviewedByUserId, rejectionReason: null },
        include: SUBMISSION_INCLUDE,
      });

      await tx.workspaceSubscription.upsert({
        where: {
          organizationId_companyId: {
            organizationId: submission.organizationId,
            companyId: submission.companyId,
          },
        },
        update: {
          planId: submission.planId,
          status: 'ACTIVE',
          activatedAt: now,
          approvedAt: now,
          approvedByUserId: reviewedByUserId,
          rejectionReason: null,
          rejectedAt: null,
        },
        create: {
          organizationId: submission.organizationId,
          companyId: submission.companyId,
          planId: submission.planId,
          status: 'ACTIVE',
          activatedAt: now,
          approvedAt: now,
          approvedByUserId: reviewedByUserId,
        },
      });

      // Mirrors AdminService.approveWorkspace: a workspace must never reach
      // an active state with an unverified owner email.
      await tx.user.updateMany({
        where: { id: submission.submittedByUserId, emailVerifiedAt: null },
        data: { emailVerifiedAt: now },
      });

      return submission;
    });

    await this.onboardingService.recomputeStep(updated.organizationId, updated.companyId);
    return toReviewed(updated);
  }

  public async rejectSubmission(
    submissionId: string,
    reviewedByUserId: string,
    reason: string,
  ): Promise<ReviewedSubmission> {
    const existing = await this.prisma.paymentSubmission.findUnique({
      where: { id: submissionId },
    });
    if (!existing) throw new NotFoundException('Payment proof not found.');
    if (existing.status === 'APPROVED') {
      throw new ConflictException('This payment was already approved and cannot be rejected.');
    }

    const now = new Date();
    const updated = await this.prisma.$transaction(async (tx) => {
      const submission = await tx.paymentSubmission.update({
        where: { id: submissionId },
        data: { status: 'REJECTED', reviewedAt: now, reviewedByUserId, rejectionReason: reason },
        include: SUBMISSION_INCLUDE,
      });

      // The workspace stays un-activated and carries the reason, so the
      // customer sees why on their own page. Rejecting a payment never
      // cancels the plan they chose — they can pay again for the same one.
      await tx.workspaceSubscription.updateMany({
        where: {
          organizationId: submission.organizationId,
          companyId: submission.companyId,
          status: { not: 'ACTIVE' },
        },
        data: { status: 'REJECTED', rejectionReason: reason, rejectedAt: now },
      });

      return submission;
    });

    await this.onboardingService.recomputeStep(updated.organizationId, updated.companyId);
    return toReviewed(updated);
  }
}

function toReviewed(row: SubmissionWithRefs): ReviewedSubmission {
  return {
    submission: toSummary(row),
    organizationId: row.organizationId,
    companyId: row.companyId,
  };
}

/**
 * The customer-facing state, derived from the two records that actually
 * exist. Never stored — so it cannot drift, and no client can set it.
 */
export function deriveBillingState(
  subscriptionStatus: string | null,
  latestSubmissionStatus: string | null,
): BillingState {
  if (subscriptionStatus === 'ACTIVE' || subscriptionStatus === 'TRIALING') return 'ACTIVE';
  if (latestSubmissionStatus === 'PENDING') return 'PENDING_VERIFICATION';
  if (latestSubmissionStatus === 'REJECTED') return 'REJECTED';
  if (!subscriptionStatus) return 'NO_SUBSCRIPTION';
  if (subscriptionStatus === 'REJECTED') return 'REJECTED';
  return 'PENDING_PAYMENT';
}

function assertReceiptAcceptable(receipt: ReceiptUpload): void {
  if (!receipt.buffer || receipt.buffer.byteLength === 0) {
    throw new BadRequestException('A payment receipt file is required.');
  }
  if (receipt.buffer.byteLength > RECEIPT_MAX_BYTES) {
    throw new BadRequestException('The receipt must be 5 MB or smaller.');
  }
  // The declared content type is checked against an allow-list and stored
  // verbatim; it is never inferred from the filename, and the filename never
  // reaches a filesystem.
  if (!RECEIPT_ALLOWED_MIME_TYPES.includes(receipt.mimeType)) {
    throw new BadRequestException('The receipt must be a JPG, PNG, WEBP image or a PDF.');
  }
}

/** Display-only: strips any path and keeps the name short. Nothing opens this. */
function safeFilename(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? 'receipt';
  return base.replace(/[^\w.\- ]/g, '_').slice(0, 255) || 'receipt';
}

function toSummary(row: SubmissionWithRefs): PaymentSubmissionSummary {
  return {
    id: row.id,
    planId: row.planId,
    planCode: row.plan.code,
    planName: row.plan.name,
    amount: row.amount.toString(),
    currency: row.currency,
    billingCycle: row.billingCycle,
    method: row.method,
    referenceId: row.referenceId,
    note: row.note,
    status: row.status,
    receiptFilename: row.receiptFilename,
    receiptMimeType: row.receiptMimeType,
    receiptBytes: row.receiptBytes,
    submittedByName: row.submittedBy.displayName,
    submittedAt: row.submittedAt.toISOString(),
    reviewedAt: row.reviewedAt?.toISOString() ?? null,
    reviewedByName: row.reviewedBy?.displayName ?? null,
    rejectionReason: row.rejectionReason,
  };
}
