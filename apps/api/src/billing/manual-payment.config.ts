import { Inject } from '@nestjs/common';
import type { ManualPaymentInstructions } from '@cloudvision/shared';

/**
 * Where manual payments are sent. Injected rather than imported so it comes
 * from environment configuration (see billing.module.ts) and is never
 * hardcoded in the frontend — the customer UI renders whatever this says.
 */
export const MANUAL_PAYMENT_INSTRUCTIONS = Symbol('MANUAL_PAYMENT_INSTRUCTIONS');

export const InjectManualPaymentInstructions = () => Inject(MANUAL_PAYMENT_INSTRUCTIONS);

/**
 * Wallet brands the payee number accepts. Labels for the customer only —
 * none of these is an integration this platform calls.
 */
export const DEFAULT_WALLET_LABELS = ['Easypaisa', 'JazzCash', 'NayaPay'];

export function manualPaymentInstructionsFromEnv(env: {
  MANUAL_PAYMENT_NUMBER: string;
  MANUAL_PAYMENT_NAME?: string;
  MANUAL_PAYMENT_BANK_NAME?: string;
  MANUAL_PAYMENT_ACCOUNT_NUMBER?: string;
  MANUAL_PAYMENT_IBAN?: string;
}): ManualPaymentInstructions {
  return {
    payeeNumber: env.MANUAL_PAYMENT_NUMBER,
    payeeName: env.MANUAL_PAYMENT_NAME?.trim() || null,
    walletLabels: [],
    bankTransferLabel: 'Bank Transfer',
    bankName: env.MANUAL_PAYMENT_BANK_NAME?.trim() || '',
    accountNumber: env.MANUAL_PAYMENT_ACCOUNT_NUMBER?.trim() || env.MANUAL_PAYMENT_NUMBER,
    iban: env.MANUAL_PAYMENT_IBAN?.trim() || '',
  };
}
