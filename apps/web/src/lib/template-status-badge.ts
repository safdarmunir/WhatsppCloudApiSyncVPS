import type { WhatsAppTemplateStatus } from '@cloudvision/shared';

/** Shared by the Templates list and the template detail page. */
export function templateStatusVariant(status: WhatsAppTemplateStatus): 'success' | 'danger' | 'warning' | 'neutral' {
  if (status === 'APPROVED') return 'success';
  if (status === 'REJECTED' || status === 'DISABLED' || status === 'ERROR') return 'danger';
  if (status === 'PENDING' || status === 'PAUSED' || status === 'SUBMITTING') return 'warning';
  return 'neutral';
}

/**
 * Meta sometimes reports "no reason" as the literal string "NONE" instead
 * of omitting the field — the API normalizes that at the source now (see
 * meta-graph-client.ts / webhook-payload.ts), but this defends the UI
 * against any already-stored "NONE" row from before that fix, or any other
 * not-actually-a-reason value. Shared by the Templates list and the
 * template detail page — the two places that render `statusReason`.
 */
export function templateStatusReasonText(statusReason: string | null | undefined): string | null {
  const trimmed = statusReason?.trim();
  if (!trimmed) return null;
  return trimmed.toUpperCase() === 'NONE' ? null : trimmed;
}
