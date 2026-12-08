/**
 * Manual payment verification.
 *
 * CloudVision has no payment gateway. A customer picks a plan, transfers the
 * money out of band (mobile wallet or a Raast/bank transfer to the same
 * number), uploads a receipt, and a SUPER_ADMIN approves or rejects it by
 * hand. Nothing in this file describes an integration the platform talks to.
 */

import type { OutboundMessageUsage } from './outbound-message-quota';

export const PAYMENT_METHODS = ['MOBILE_WALLET', 'BANK_TRANSFER'] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];

export const PAYMENT_SUBMISSION_STATUSES = ['PENDING', 'APPROVED', 'REJECTED'] as const;
export type PaymentSubmissionStatus = (typeof PAYMENT_SUBMISSION_STATUSES)[number];

export const BILLING_CYCLES = ['MONTHLY', 'YEARLY'] as const;
export type BillingCycle = (typeof BILLING_CYCLES)[number];

/**
 * The single state a customer's billing screen is in. Derived server-side
 * from the WorkspaceSubscription plus the workspace's latest
 * PaymentSubmission — never stored, so it can't drift from the two records
 * it summarises, and never settable by a client.
 */
export const BILLING_STATES = [
  /** No plan chosen yet. */
  'NO_SUBSCRIPTION',
  /** Plan chosen, no payment proof submitted yet (or the last one was withdrawn). */
  'PENDING_PAYMENT',
  /** Proof submitted, waiting on a SUPER_ADMIN. */
  'PENDING_VERIFICATION',
  /** Approved — the workspace has full access. */
  'ACTIVE',
  /** Last proof was rejected; the customer can submit another. */
  'REJECTED',
] as const;
export type BillingState = (typeof BILLING_STATES)[number];

/** Receipt uploads: an image or a PDF, capped well under the API body limit. */
export const RECEIPT_ALLOWED_MIME_TYPES: readonly string[] = [
  'image/jpeg',
  'image/png',
  'image/webp',
  'application/pdf',
];
export const RECEIPT_MAX_BYTES = 5 * 1024 * 1024;

export interface PaymentSubmissionSummary {
  id: string;
  planId: string;
  planCode: string;
  planName: string;
  amount: string;
  currency: 'USD' | 'PKR';
  billingCycle: BillingCycle;
  method: PaymentMethod;
  referenceId: string;
  note: string | null;
  status: PaymentSubmissionStatus;
  receiptFilename: string;
  receiptMimeType: string;
  receiptBytes: number;
  submittedByName: string | null;
  submittedAt: string;
  reviewedAt: string | null;
  reviewedByName: string | null;
  rejectionReason: string | null;
}

/** Admin list row — adds the workspace identity a SUPER_ADMIN needs. */
export interface AdminPaymentSubmissionRow extends PaymentSubmissionSummary {
  organizationId: string;
  companyId: string;
  organizationName: string;
  companyName: string;
  submittedByEmail: string | null;
  /** The workspace's subscription status at the time the row was read. */
  subscriptionStatus: string | null;
}

/**
 * Where to send a manual payment. Served from API configuration
 * from environment configuration so bank details are never hardcoded in the
 * frontend and can differ per environment.
 */
export interface ManualPaymentInstructions {
  /** Legacy payee field retained for existing API clients. */
  payeeNumber: string;
  /** Display name of the account holder, when configured. */
  payeeName: string | null;
  /** Wallet brands this number accepts — labels only, not integrations. */
  walletLabels: string[];
  bankTransferLabel: string;
  bankName: string;
  accountNumber: string;
  iban: string;
}

/** Everything the customer's Subscription page needs, in one read. */
export interface BillingOverview {
  state: BillingState;
  subscriptionStatus: string | null;
  planCode: string | null;
  planName: string | null;
  /** The workspace's own latest submission, whatever its status. */
  latestSubmission: PaymentSubmissionSummary | null;
  /** True when a new proof may be submitted right now. */
  canSubmitProof: boolean;
  /**
   * Whether the workspace may use the product right now. Mirrors the API's
   * ENTITLED_SUBSCRIPTION_STATUSES (ACTIVE, TRIALING, PAST_DUE) exactly, so
   * the navigation shell and the backend agree on one definition.
   *
   * Deliberately separate from `state`: PAST_DUE is entitled but is still a
   * payment state the customer must act on, so it keeps a non-ACTIVE `state`
   * (and therefore `canSubmitProof: true`) while retaining full access.
   */
  entitled: boolean;
  instructions: ManualPaymentInstructions;
  whatsappConnected: boolean;
  /** This month's outbound-message allowance — see OutboundMessageUsage. */
  outboundMessages: OutboundMessageUsage;
}

/** The price a given plan + cycle costs, used for the amount shown and checked. */
export function priceForCycle(
  plan: { monthlyPrice: string; yearlyPrice: string },
  cycle: BillingCycle,
): string {
  return cycle === 'YEARLY' ? plan.yearlyPrice : plan.monthlyPrice;
}
