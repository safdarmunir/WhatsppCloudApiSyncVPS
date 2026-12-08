import { z } from 'zod';

/**
 * The team inbox: conversation workflow state, contact tags, internal notes
 * and saved replies.
 *
 * Kept in its own module (and its own package export) so the browser bundle
 * can import these types and schemas without pulling in anything Node-only.
 */

// --- conversation workflow ------------------------------------------------

/**
 * OPEN and CLOSED predate the team inbox and are preserved so every stored
 * row and the public /v1 contract stay valid. The inbox works in OPEN,
 * PENDING and RESOLVED.
 */
export const CONVERSATION_STATUSES = ['OPEN', 'CLOSED', 'PENDING', 'RESOLVED'] as const;
export type ConversationStatus = (typeof CONVERSATION_STATUSES)[number];

/** The three a user can choose from the inbox. CLOSED is legacy-only. */
export const CONVERSATION_WORKFLOW_STATUSES = ['OPEN', 'PENDING', 'RESOLVED'] as const;
export type ConversationWorkflowStatus = (typeof CONVERSATION_WORKFLOW_STATUSES)[number];

export const CONVERSATION_STATUS_LABELS: Record<ConversationStatus, string> = {
  OPEN: 'Open',
  PENDING: 'Pending',
  RESOLVED: 'Resolved',
  CLOSED: 'Closed',
};

export const CONVERSATION_PRIORITIES = ['NORMAL', 'HIGH', 'URGENT'] as const;
export type ConversationPriority = (typeof CONVERSATION_PRIORITIES)[number];

export const CONVERSATION_PRIORITY_LABELS: Record<ConversationPriority, string> = {
  NORMAL: 'Normal',
  HIGH: 'High',
  URGENT: 'Urgent',
};

/** The left panel's primary tabs. "unread" is a view, not a stored status. */
export const CONVERSATION_VIEWS = ['open', 'unread', 'pending', 'resolved', 'archived'] as const;
export type ConversationView = (typeof CONVERSATION_VIEWS)[number];

// CONVERSATION_ASSIGNMENT_FILTERS already lives in messaging.ts and is the
// same set the existing Inbox uses; it is reused rather than redefined.

/** Mirrors AiHandoverState; duplicated here so the filter needs no AI import. */
export const CONVERSATION_AI_FILTERS = ['any', 'AI', 'HUMAN', 'PAUSED'] as const;
export type ConversationAiFilter = (typeof CONVERSATION_AI_FILTERS)[number];

export const CONVERSATION_PAGE_SIZE = 30;
export const MESSAGE_PAGE_SIZE = 40;

// --- query schemas --------------------------------------------------------

// listConversationsQuerySchema lives in schemas.ts beside the other request
// shapes; it was extended there rather than replaced, so `archived=true`
// keeps working for clients that predate the team inbox.

export const listMessagesQuerySchema = z.object({
  /**
   * Cursor for older history: the id of the oldest message already on screen.
   * Absent means "the latest page", which is what opening a conversation wants.
   */
  before: z.string().uuid().optional(),
  /**
   * Cursor for *newer* messages: the id of the newest message already on
   * screen. This is what polling uses — it returns only what has arrived
   * since, so a quiet conversation costs an empty array rather than a
   * re-download of its history.
   */
  after: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(MESSAGE_PAGE_SIZE),
});
export type ListMessagesQuery = z.output<typeof listMessagesQuerySchema>;

/**
 * The most message ids one status poll may ask about. The Inbox only tracks
 * recent outgoing messages that can still change (PENDING, SENT, DELIVERED),
 * so a real thread rarely comes close; the cap keeps the query bounded.
 */
export const MESSAGE_STATUS_POLL_MAX_IDS = 20;

/**
 * `?ids=a,b,c` — the messages whose current delivery status the open thread
 * wants. Comma-separated because it is a GET polled every few seconds; the
 * ids are de-duplicated so a repeated id cannot widen the query.
 */
export const messageStatusesQuerySchema = z.object({
  ids: z
    .string()
    .trim()
    .min(1, 'At least one message id is required.')
    .transform((value) => [...new Set(value.split(',').map((id) => id.trim()).filter(Boolean))])
    .pipe(
      z
        .array(z.string().uuid('Message ids must be UUIDs.'))
        .min(1, 'At least one message id is required.')
        .max(MESSAGE_STATUS_POLL_MAX_IDS, `At most ${MESSAGE_STATUS_POLL_MAX_IDS} message ids per request.`),
    ),
});
export type MessageStatusesQuery = z.output<typeof messageStatusesQuerySchema>;

/**
 * One row of a status poll: only what the Inbox needs to move a tick along.
 * Never a body, caption or media reference.
 */
export interface MessageStatusUpdate {
  id: string;
  status: 'RECEIVED' | 'PENDING' | 'SENT' | 'DELIVERED' | 'READ' | 'FAILED';
  updatedAt: string;
  clientRequestId: string | null;
}

// --- mutation schemas -----------------------------------------------------

export const setConversationStatusSchema = z.object({
  status: z.enum(CONVERSATION_WORKFLOW_STATUSES),
});

export const setConversationPrioritySchema = z.object({
  priority: z.enum(CONVERSATION_PRIORITIES),
});

export const TAG_COLORS = ['neutral', 'primary', 'success', 'warning', 'danger'] as const;
export type TagColor = (typeof TAG_COLORS)[number];

export const createContactTagSchema = z.object({
  name: z.string().trim().min(1).max(60),
  description: z.string().trim().max(300).optional(),
  color: z.enum(TAG_COLORS).default('neutral'),
});
export type CreateContactTagInput = z.input<typeof createContactTagSchema>;

export const updateContactTagSchema = createContactTagSchema.partial();

export const assignContactTagSchema = z.object({ tagId: z.string().uuid() });

export const createInternalNoteSchema = z.object({
  body: z.string().trim().min(1).max(5000),
});
export type CreateInternalNoteInput = z.input<typeof createInternalNoteSchema>;

export const savedReplySchema = z.object({
  title: z.string().trim().min(1).max(120),
  body: z.string().trim().min(1).max(4096),
  /** Stored without the leading slash; the composer adds it for display. */
  shortcut: z
    .string()
    .trim()
    .max(40)
    .regex(/^\/?[a-z0-9_-]*$/i, 'A shortcut may contain only letters, numbers, hyphens and underscores.')
    .optional()
    .transform((value) => (value ? value.replace(/^\/+/, '') : undefined)),
});
export type SavedReplyInput = z.input<typeof savedReplySchema>;

export const BULK_ACTIONS = ['assign', 'unassign', 'status', 'priority', 'tag', 'archive'] as const;
export type BulkAction = (typeof BULK_ACTIONS)[number];

/** Bounded so one request cannot rewrite an entire workspace. */
export const BULK_MAX_CONVERSATIONS = 50;

export const bulkConversationActionSchema = z.object({
  conversationIds: z.array(z.string().uuid()).min(1).max(BULK_MAX_CONVERSATIONS),
  action: z.enum(BULK_ACTIONS),
  assignedToUserId: z.string().uuid().nullable().optional(),
  status: z.enum(CONVERSATION_WORKFLOW_STATUSES).optional(),
  priority: z.enum(CONVERSATION_PRIORITIES).optional(),
  tagId: z.string().uuid().optional(),
});
export type BulkConversationActionInput = z.input<typeof bulkConversationActionSchema>;

// --- view models ----------------------------------------------------------

export interface ContactTagView {
  id: string;
  name: string;
  description: string | null;
  color: TagColor;
  /** How many contacts carry it. Only filled where the list view needs it. */
  contactCount?: number;
  createdAt: string;
}

export interface InternalNoteView {
  id: string;
  conversationId: string;
  body: string;
  author: { userId: string; displayName: string | null; email: string } | null;
  createdAt: string;
  updatedAt: string;
}

export interface SavedReplyView {
  id: string;
  title: string;
  body: string;
  shortcut: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ConversationActivityView {
  id: string;
  action: string;
  /** Rendered sentence, built server-side so the client needs no lookup table. */
  summary: string;
  actor: { userId: string; displayName: string | null; email: string } | null;
  occurredAt: string;
}

/** Response metrics kept on the conversation. Milliseconds, or null. */
export interface ConversationMetricsView {
  firstHumanResponseMs: number | null;
  lastHumanResponseMs: number | null;
  lastInboundAt: string | null;
  lastOutboundAt: string | null;
  lastHumanOutboundAt: string | null;
}

export interface ConversationListResult<TSummary> {
  conversations: TSummary[];
  total: number;
  page: number;
  pageSize: number;
  /** Counts for the view tabs, so the badges do not need extra requests. */
  counts: { open: number; unread: number; pending: number; resolved: number };
}

/**
 * The audit actions the activity timeline renders. Delivery and read
 * callbacks are deliberately absent: the timeline is for decisions people
 * made, not for webhook traffic.
 */
export const CONVERSATION_ACTIVITY_ACTIONS = [
  // Already written by InboxController before the team inbox existed.
  'conversations.assigned',
  'conversations.unassigned',
  'conversations.archived',
  'conversations.restored',
  // Added by the team inbox, in the same namespace.
  'conversations.status_changed',
  'conversations.priority_changed',
  'conversations.tag_added',
  'conversations.tag_removed',
  'conversations.note_created',
  'conversations.note_deleted',
  // Written by AiHandoverService.
  'ai_agent.conversation_taken_over',
  'ai_agent.conversation_resumed',
  'ai_agent.conversation_paused',
] as const;

/** Formats a response duration for the CRM panel. */
export function formatResponseDuration(ms: number | null | undefined): string | null {
  if (ms === null || ms === undefined || ms < 0) return null;
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours < 24) return rest ? `${hours}h ${rest}m` : `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

/**
 * Remaining time in WhatsApp's 24-hour customer-service window.
 *
 * Returns null when the window is closed or there has never been an inbound
 * message — the UI then says so plainly rather than inventing a number.
 */
export function serviceWindowRemainingMs(lastInboundAt: string | Date | null, now: Date = new Date()): number | null {
  if (!lastInboundAt) return null;
  const last = typeof lastInboundAt === 'string' ? new Date(lastInboundAt) : lastInboundAt;
  if (Number.isNaN(last.getTime())) return null;
  const remaining = last.getTime() + 24 * 60 * 60 * 1000 - now.getTime();
  return remaining > 0 ? remaining : null;
}
