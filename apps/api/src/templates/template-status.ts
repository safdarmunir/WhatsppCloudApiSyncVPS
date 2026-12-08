import type { WhatsAppTemplateStatus } from '@cloudvision/database';

/**
 * The only statuses Meta itself ever reports back (via `listTemplates`,
 * `getTemplate`, or the `message_template_status_update` webhook) — DRAFT,
 * SUBMITTING, and ERROR are states this platform assigns itself and Meta
 * never sends. Shared by TemplatesService (sync/submit/refresh) and
 * WebhooksService (status-update events) so both map Meta's status strings
 * identically.
 */
const KNOWN_META_STATUSES: readonly string[] = ['APPROVED', 'PENDING', 'REJECTED', 'PAUSED', 'DISABLED'];

export function mapTemplateStatus(status: string | undefined): WhatsAppTemplateStatus {
  if (status && KNOWN_META_STATUSES.includes(status)) {
    return status as WhatsAppTemplateStatus;
  }
  return 'UNKNOWN';
}
