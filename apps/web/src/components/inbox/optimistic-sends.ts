import type { MessageSummary } from '@cloudvision/shared';

/**
 * Optimistic text sending for the Inbox.
 *
 * A send is shown the moment it is made, then reconciled with the message the
 * server persisted. The server stays the source of truth; nothing here is
 * ever written back, and the optimistic states below exist only in the
 * browser — they are not MessageStatus values.
 *
 * Reconciliation is by `clientRequestId`: the browser generates it, sends it
 * with the request, and the server stores it (unique per workspace) and
 * returns it on the persisted message. Whichever copy arrives first — the
 * send response or a poll — replaces the optimistic bubble. Text is never
 * compared.
 */

export type PendingSendState = 'sending' | 'failed';

export interface PendingSend {
  /** Also the idempotency key: a retry reuses it, so it can never send twice. */
  clientRequestId: string;
  conversationId: string;
  body: string;
  state: PendingSendState;
  /** Safe, user-facing reason for a failure. */
  error: string | null;
  createdAt: string;
  /**
   * The persisted message, once the server has returned it but before it is
   * part of the loaded thread (e.g. the user was on another conversation, or
   * the thread was still loading when the response came back).
   */
  server: MessageSummary | null;
}

export interface ThreadItem {
  /** Stable across reconciliation, so React keeps the same DOM node. */
  key: string;
  message: MessageSummary;
  /** Present while this bubble is still a local, unconfirmed send. */
  pending: { state: PendingSendState; error: string | null } | null;
}

/**
 * The render key for a message: one per send, not per row. An outbound
 * message is keyed by its client request id, so the optimistic bubble and
 * the persisted message it becomes share a key — no remount, no flicker, and
 * the scroll hook sees no change in the list.
 */
export function threadKey(message: { id?: string; clientRequestId?: string | null }): string {
  return message.clientRequestId ? `send:${message.clientRequestId}` : (message.id ?? '');
}

/** How far along a message is. FAILED ranks with SENT: neither overrides the other. */
const STATUS_RANK: Record<MessageSummary['status'], number> = {
  RECEIVED: 0,
  PENDING: 0,
  SENT: 1,
  FAILED: 1,
  DELIVERED: 2,
  READ: 3,
};

/** The more advanced of two copies of the same message. Ties keep `current`. */
export function newerCopy(current: MessageSummary, incoming: MessageSummary): MessageSummary {
  return STATUS_RANK[incoming.status] > STATUS_RANK[current.status] ? incoming : current;
}

/**
 * Merges server messages into the loaded thread: new ids are appended in the
 * order received; an id already present is replaced only by a more advanced
 * copy, so a late send response can never roll a poll's DELIVERED back to SENT.
 */
export function mergeServerMessages(current: readonly MessageSummary[], incoming: readonly MessageSummary[]): MessageSummary[] {
  if (incoming.length === 0) return current as MessageSummary[];
  const index = new Map(current.map((message, position) => [message.id, position]));
  const next = [...current];
  let changed = false;
  for (const message of incoming) {
    const position = index.get(message.id);
    if (position === undefined) {
      index.set(message.id, next.length);
      next.push(message);
      changed = true;
    } else {
      const merged = newerCopy(next[position]!, message);
      if (merged !== next[position]) {
        next[position] = merged;
        changed = true;
      }
    }
  }
  return changed ? next : (current as MessageSummary[]);
}

/** Outgoing statuses Meta can still move forward. READ and FAILED are final. */
const WATCHED_STATUSES = new Set<MessageSummary['status']>(['PENDING', 'SENT', 'DELIVERED']);

/** Status changes older than this are left for the next thread open. */
export const STATUS_WATCH_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * The persisted outgoing messages whose ticks can still change: the newest
 * `max` that are PENDING, SENT or DELIVERED and from the last day. READ and
 * FAILED messages are never asked about again, and neither is an
 * optimistic bubble — it has no server id until its send is answered.
 */
export function statusWatchIds(
  messages: readonly MessageSummary[],
  now: number,
  max: number,
  maxAgeMs: number = STATUS_WATCH_MAX_AGE_MS,
): string[] {
  const ids: string[] = [];
  for (let index = messages.length - 1; index >= 0 && ids.length < max; index -= 1) {
    const message = messages[index]!;
    if (message.direction !== 'OUTBOUND' || !WATCHED_STATUSES.has(message.status)) continue;
    if (message.id.startsWith('local:')) continue;
    if (now - Date.parse(message.createdAt) > maxAgeMs) continue;
    ids.push(message.id);
  }
  return ids.reverse();
}

/**
 * Folds a status poll into the loaded thread. Only the `status` of a message
 * already on screen changes, and only forward (the same rank rule as
 * mergeServerMessages): a late SENT can never undo DELIVERED, and READ is
 * never rolled back. Untouched messages keep their object identity, and an
 * unchanged thread is returned as the same array — so nothing re-renders
 * and no bubble is re-mounted.
 */
export function applyStatusUpdates(
  current: readonly MessageSummary[],
  updates: readonly { id: string; status: MessageSummary['status'] }[],
): MessageSummary[] {
  if (updates.length === 0) return current as MessageSummary[];
  const byId = new Map(updates.map((update) => [update.id, update.status]));
  let changed = false;
  const next = current.map((message) => {
    const status = byId.get(message.id);
    if (!status || STATUS_RANK[status] <= STATUS_RANK[message.status]) return message;
    changed = true;
    return { ...message, status };
  });
  return changed ? next : (current as MessageSummary[]);
}

/** The bubble an optimistic send shows until the server answers. */
export function optimisticMessage(send: PendingSend): MessageSummary {
  if (send.server) return send.server;
  return {
    id: `local:${send.clientRequestId}`,
    conversationId: send.conversationId,
    direction: 'OUTBOUND',
    type: 'TEXT',
    status: send.state === 'failed' ? 'FAILED' : 'PENDING',
    body: send.body,
    caption: null,
    templateName: null,
    metaMessageId: null,
    safeErrorMessage: send.error,
    sentAt: null,
    deliveredAt: null,
    readAt: null,
    failedAt: null,
    clientRequestId: send.clientRequestId,
    createdAt: send.createdAt,
  };
}

/**
 * What the thread renders: the persisted messages, then this conversation's
 * sends that the thread does not contain yet. A send whose persisted copy is
 * already in the thread is not rendered twice — the persisted copy wins, in
 * its place, under the same key.
 */
export function buildThreadItems(
  persisted: readonly MessageSummary[],
  sends: readonly PendingSend[],
  conversationId: string,
): ThreadItem[] {
  const known = new Set(persisted.map((message) => message.clientRequestId).filter(Boolean));
  const items: ThreadItem[] = persisted.map((message) => ({ key: threadKey(message), message, pending: null }));
  for (const send of sends) {
    if (send.conversationId !== conversationId || known.has(send.clientRequestId)) continue;
    const message = optimisticMessage(send);
    items.push({
      key: threadKey(message),
      message,
      // Once the server has answered, the bubble shows the real status.
      pending: send.server ? null : { state: send.state, error: send.error },
    });
  }
  return items;
}

/** Sends whose persisted copy is now in the loaded thread can be forgotten. */
export function settledSends(
  sends: readonly PendingSend[],
  persisted: readonly MessageSummary[],
  conversationId: string,
): PendingSend[] {
  const known = new Set(persisted.map((message) => message.clientRequestId).filter(Boolean));
  const remaining = sends.filter((send) => !(send.conversationId === conversationId && known.has(send.clientRequestId)));
  return remaining.length === sends.length ? (sends as PendingSend[]) : remaining;
}

export function newClientRequestId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  // RFC 4122 v4 from getRandomValues, for older browsers.
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
