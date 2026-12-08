export const WHATSAPP_TEMPLATE_STATUSES = [
  'DRAFT',
  'SUBMITTING',
  'APPROVED',
  'PENDING',
  'REJECTED',
  'PAUSED',
  'DISABLED',
  'ERROR',
  'UNKNOWN',
] as const;
export type WhatsAppTemplateStatus = (typeof WHATSAPP_TEMPLATE_STATUSES)[number];

export interface TemplateSummary {
  id: string;
  connectionId: string;
  metaTemplateId: string | null;
  name: string;
  language: string;
  category: string | null;
  status: WhatsAppTemplateStatus;
  /** Raw Meta `components` array — header/body/footer/buttons. */
  components: unknown;
  /** Meta's rejection reason, or a safe summary of why submission failed — null otherwise. */
  statusReason: string | null;
  lastSyncedAt: string;
  createdAt: string;
}

/** Meta's three WhatsApp template categories — required on every template. */
export const TEMPLATE_CATEGORIES = ['MARKETING', 'UTILITY', 'AUTHENTICATION'] as const;
export type TemplateCategory = (typeof TEMPLATE_CATEGORIES)[number];

/** `NONE` means no header component at all. `LOCATION` is supported by Meta only for some template configurations. */
export const TEMPLATE_HEADER_TYPES = ['NONE', 'TEXT', 'IMAGE', 'VIDEO', 'DOCUMENT', 'LOCATION'] as const;
export type TemplateHeaderType = (typeof TEMPLATE_HEADER_TYPES)[number];

/** Quick reply, Visit website (URL), Call phone (PHONE_NUMBER), Copy offer code (MARKETING only). */
export const TEMPLATE_BUTTON_TYPES = ['QUICK_REPLY', 'URL', 'PHONE_NUMBER', 'COPY_CODE'] as const;
export type TemplateButtonType = (typeof TEMPLATE_BUTTON_TYPES)[number];

export const MESSAGE_DIRECTIONS = ['INBOUND', 'OUTBOUND'] as const;
export type MessageDirection = (typeof MESSAGE_DIRECTIONS)[number];

/** IMAGE/VIDEO/AUDIO/DOCUMENT are Step 1 data-model prep only — no webhook,
 * Meta media API, or UI code produces them yet; inbound media messages
 * still land as UNKNOWN until that follow-up work lands. Listed here so
 * this type stays a superset of the Prisma `MessageType` enum it mirrors. */
export const MESSAGE_TYPES = [
  'TEXT',
  'TEMPLATE',
  'UNKNOWN',
  'IMAGE',
  'VIDEO',
  'AUDIO',
  'DOCUMENT',
] as const;
export type MessageType = (typeof MESSAGE_TYPES)[number];

export const MESSAGE_STATUSES = [
  'RECEIVED',
  'PENDING',
  'SENT',
  'DELIVERED',
  'READ',
  'FAILED',
] as const;
export type MessageStatus = (typeof MESSAGE_STATUSES)[number];

export interface MessageSummary {
  id: string;
  conversationId: string;
  direction: MessageDirection;
  type: MessageType;
  status: MessageStatus;
  body: string | null;
  /** Caption on an IMAGE/VIDEO/AUDIO/DOCUMENT message, if the sender attached one. Optional so pre-Step-3 consumers (e.g. apps/mobile's optimistic-send literal) don't need updating. */
  caption?: string | null;
  templateName: string | null;
  metaMessageId: string | null;
  safeErrorMessage: string | null;
  sentAt: string | null;
  deliveredAt: string | null;
  readAt: string | null;
  failedAt: string | null;
  /** True when the AI agent wrote this reply, so the Inbox can label it. Optional so older consumers need no change. */
  aiGenerated?: boolean;
  /**
   * The idempotency key the send was made with (outbound only; null for
   * inbound). The Inbox generates it before an optimistic send and uses it to
   * recognise its own message when the persisted copy arrives — from the send
   * response or from polling, whichever is first — without ever matching on
   * text. Optional so older consumers need no change.
   */
  clientRequestId?: string | null;
  createdAt: string;
}

export interface ConversationSummary {
  id: string;
  contactId: string;
  contactWaId: string;
  contactDisplayName: string | null;
  /** Team-inbox workflow status. OPEN/CLOSED predate it and remain valid. */
  status: 'OPEN' | 'CLOSED' | 'PENDING' | 'RESOLVED';
  unreadCount: number;
  lastInboundAt: string | null;
  lastMessageAt: string | null;
  /** Whether a free-form reply is currently allowed (last inbound <= 24h ago). */
  customerServiceWindowOpen: boolean;
  /** Team-inbox workflow fields. Optional so pre-team-inbox consumers (apps/mobile, the public API mapper) need no change. */
  priority?: 'NORMAL' | 'HIGH' | 'URGENT';
  /** Relational CRM tags on the contact, for the list row and CRM panel. */
  tags?: Array<{ id: string; name: string; color: string }>;
  /** Who is answering: mirrors AiConversationState, null when no agent exists. */
  aiHandoverState?: 'AI' | 'HUMAN' | 'PAUSED' | null;
  /** Unsent-note count is deliberately absent: notes are loaded with the panel. */
  lastOutboundAt?: string | null;
  lastHumanOutboundAt?: string | null;
  firstHumanResponseMs?: number | null;
  lastHumanResponseMs?: number | null;
  /**
   * The contact fields the CRM panel shows. Deliberately the columns that
   * already exist on Contact rather than a generic custom-field system.
   */
  contact?: {
    email: string | null;
    companyName: string | null;
    city: string | null;
    notes: string | null;
    createdAt: string;
    lastContactedAt: string | null;
  };
  /** Preview of the most recent message, for the compact list row. */
  lastMessagePreview?: string | null;
  lastMessageDirection?: MessageDirection | null;
  /** Set when archived (hidden from the active Inbox, but not deleted). */
  archivedAt: string | null;
  createdAt: string;
  /**
   * Owning agent for this conversation, or null when Unassigned. Optional
   * (not just nullable) so pre-Step-6 consumers (apps/mobile, existing
   * tests) don't need updating — same convention as MessageSummary.caption.
   */
  assignedTo?: { userId: string; displayName: string | null; email: string } | null;
}

/** Foundation for the Mine/Unassigned/Assigned/All inbox views. "Assigned" means assigned to anyone — not to be confused with "Mine". */
export const CONVERSATION_ASSIGNMENT_FILTERS = ['all', 'mine', 'unassigned', 'assigned'] as const;
export type ConversationAssignmentFilter = (typeof CONVERSATION_ASSIGNMENT_FILTERS)[number];

export interface ContactSummary {
  id: string;
  waId: string;
  displayName: string | null;
  email: string | null;
  pictureUrl: string | null;
  companyName: string | null;
  city: string | null;
  tags: string[];
  notes: string | null;
  conversationId: string | null;
  /** Whether a free-form message can be sent to this contact right now. */
  customerServiceWindowOpen: boolean;
  lastMessageAt: string | null;
  lastContactedAt: string | null;
  createdAt: string;
}

export interface ContactListResult {
  contacts: ContactSummary[];
  total: number;
  page: number;
  pageSize: number;
}

/**
 * Where a workspace stands against `Plan.contactLimit` (enforced by the
 * API's ContactQuotaService).
 *
 * `limit`/`remaining` are null when the workspace has no subscription row —
 * the platform's long-standing "legacy data is unlimited" convention.
 * `used` can exceed `limit`, because an inbound customer message always
 * creates its contact regardless of the plan; `remaining` is floored at 0
 * and never goes negative.
 */
export interface ContactUsageSummary {
  used: number;
  limit: number | null;
  remaining: number | null;
}

/** The WhatsApp Cloud API business rule: free-form text only within 24h of the last inbound message. */
export const CUSTOMER_SERVICE_WINDOW_MS = 24 * 60 * 60 * 1000;

export function isCustomerServiceWindowOpen(
  lastInboundAt: string | Date | null,
  now: Date = new Date(),
): boolean {
  if (!lastInboundAt) return false;
  const lastInboundTime = lastInboundAt instanceof Date ? lastInboundAt : new Date(lastInboundAt);
  return now.getTime() - lastInboundTime.getTime() <= CUSTOMER_SERVICE_WINDOW_MS;
}
