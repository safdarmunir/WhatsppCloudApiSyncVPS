import { Prisma } from '@cloudvision/database';
import type { ListConversationsQuery } from '@cloudvision/shared';

/**
 * Translating the team inbox's filter bar into one Prisma `where`.
 *
 * Every filter is applied in the database. The list endpoint is the busiest
 * read in the product and a workspace can hold far more conversations than
 * fit on a screen, so nothing here is ever "fetch all and filter in React".
 */

export interface ConversationFilterContext {
  organizationId: string;
  companyId: string;
  /** Resolves the "Mine" filter; absent for a service-to-service caller. */
  currentUserId?: string;
}

/**
 * The archive axis is independent of workflow status: `archived` lists only
 * archived threads, every other view lists only unarchived ones.
 */
export function conversationWhere(
  query: ListConversationsQuery,
  context: ConversationFilterContext,
): Prisma.ConversationWhereInput {
  const { organizationId, companyId, currentUserId } = context;
  const view = query.view ?? (query.archived ? 'archived' : 'open');

  const where: Prisma.ConversationWhereInput = {
    organizationId,
    companyId,
    archivedAt: view === 'archived' ? { not: null } : null,
  };

  // "unread" is a view over OPEN/PENDING work, not a stored status: a
  // resolved thread with an old unread counter is not outstanding work.
  if (view === 'unread') {
    where.unreadCount = { gt: 0 };
    where.status = { in: ['OPEN', 'PENDING'] };
  } else if (view === 'pending') {
    where.status = 'PENDING';
  } else if (view === 'resolved') {
    where.status = 'RESOLVED';
  } else if (view === 'open') {
    // CLOSED predates the team inbox and no code sets it; it is listed with
    // OPEN so a legacy row can never become invisible.
    where.status = { in: ['OPEN', 'CLOSED'] };
  }

  if (query.assignment === 'unassigned') where.assignedToUserId = null;
  else if (query.assignment === 'assigned') where.assignedToUserId = { not: null };
  else if (query.assignment === 'mine') where.assignedToUserId = currentUserId ?? '__no_user__';

  // An explicit teammate wins over the coarse assignment filter.
  if (query.assignedToUserId) where.assignedToUserId = query.assignedToUserId;

  if (query.priority) where.priority = query.priority;

  if (query.aiState && query.aiState !== 'any') {
    // A conversation with no state row follows the workspace default, so
    // "AI" must also match threads that have never been touched.
    where.aiState =
      query.aiState === 'AI'
        ? { is: { handoverState: 'AI' } }
        : { is: { handoverState: query.aiState } };
    if (query.aiState === 'AI') {
      delete where.aiState;
      where.OR = [{ aiState: { is: { handoverState: 'AI' } } }, { aiState: { is: null } }];
    }
  }

  // Every selected tag must be present (narrowing, not widening).
  if (query.tagIds.length > 0) {
    where.contact = {
      is: {
        AND: query.tagIds.map((tagId) => ({ tagAssignments: { some: { tagId } } })),
      },
    };
  }

  const search = query.search?.trim();
  if (search) {
    const contactMatch: Prisma.ContactWhereInput = {
      OR: [
        { displayName: { contains: search, mode: 'insensitive' } },
        { waId: { contains: search } },
        { companyName: { contains: search, mode: 'insensitive' } },
      ],
    };
    // Combined with a tag filter rather than replacing it.
    where.contact = where.contact
      ? { is: { AND: [(where.contact as { is: Prisma.ContactWhereInput }).is, contactMatch] } }
      : { is: contactMatch };
  }

  return where;
}

/**
 * Newest activity first. `lastMessageAt` is maintained by the send and
 * inbound paths, so a delivery or read callback — which does not touch it —
 * cannot reorder the list.
 */
export const CONVERSATION_ORDER: Prisma.ConversationOrderByWithRelationInput[] = [
  { lastMessageAt: { sort: 'desc', nulls: 'last' } },
  { createdAt: 'desc' },
];

/**
 * What the compact list row shows beneath the contact name.
 *
 * A media message has no body worth previewing, so it is described by kind
 * instead of showing an empty line or a raw payload.
 */
export function previewText(preview: { body: string | null; type: string }): string {
  const text = preview.body?.replace(/\s+/g, ' ').trim();
  if (text) return text.slice(0, 140);
  switch (preview.type) {
    case 'IMAGE':
      return 'Photo';
    case 'VIDEO':
      return 'Video';
    case 'AUDIO':
      return 'Voice message';
    case 'DOCUMENT':
      return 'Document';
    case 'TEMPLATE':
      return 'Template message';
    default:
      return 'Attachment';
  }
}
