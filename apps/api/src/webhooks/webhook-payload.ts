/**
 * Lenient, defensive parsing helpers for the WhatsApp Cloud API webhook
 * payload shape. External, untrusted input — every accessor tolerates a
 * missing/malformed field instead of throwing, so one odd payload can
 * never crash ingestion for everyone else.
 */
export interface MetaWebhookMessage {
  id?: string;
  from?: string;
  timestamp?: string;
  type?: string;
  text?: { body?: string };
  button?: { text?: string };
  interactive?: { button_reply?: { title?: string }; list_reply?: { title?: string } };
  /** Present on `type: "image"` messages — Meta's Media object id/mime_type
   * (never a permanent URL; the `url` field is temporary and not stored). */
  image?: { id?: string; mime_type?: string; sha256?: string; caption?: string };
  /** Present on `type: "audio"` messages (voice notes and shared audio
   * files alike) — Meta's Media object id/mime_type. Unlike image/video/
   * document, Meta's audio object never actually includes a caption (audio
   * messages cannot carry one); `caption` is typed here only for
   * consistency with the other media parsers and defensive-parsing style. */
  audio?: { id?: string; mime_type?: string; caption?: string };
}

export interface MetaWebhookStatus {
  id?: string;
  status?: string;
  timestamp?: string;
  errors?: Array<{ title?: string }>;
}

export interface MetaWebhookValue {
  metadata?: { phone_number_id?: string };
  contacts?: Array<{ wa_id?: string; profile?: { name?: string } }>;
  messages?: MetaWebhookMessage[];
  statuses?: MetaWebhookStatus[];
  /** Present on `field: "account_update"` changes — e.g. "PARTNER_ADDED"
   * when a customer completes the Meta-hosted Embedded Signup link. */
  event?: string;
  waba_info?: { waba_id?: string; business_id?: string };
  waba_id?: string;
}

export interface MetaWebhookChange {
  value?: MetaWebhookValue;
  field?: string;
}

interface MetaWebhookEntry {
  id?: string;
  changes?: MetaWebhookChange[];
}

interface MetaWebhookPayloadShape {
  object?: string;
  entry?: MetaWebhookEntry[];
}

export function extractPhoneNumberId(payload: unknown): string | null {
  for (const change of extractChanges(payload)) {
    const id = change.value?.metadata?.phone_number_id;
    if (id) return id;
  }
  return null;
}

export function extractChanges(payload: unknown): MetaWebhookChange[] {
  const shape = payload as MetaWebhookPayloadShape;
  const changes: MetaWebhookChange[] = [];
  if (!shape || typeof shape !== 'object' || !Array.isArray(shape.entry)) return changes;
  for (const entry of shape.entry) {
    if (Array.isArray(entry?.changes)) {
      changes.push(...entry.changes);
    }
  }
  return changes;
}

export function extractInboundBody(message: MetaWebhookMessage): string | null {
  return (
    message.text?.body ??
    message.button?.text ??
    message.interactive?.button_reply?.title ??
    message.interactive?.list_reply?.title ??
    null
  );
}

export interface InboundImageMedia {
  mediaId: string | null;
  mimeType: string | null;
  caption: string | null;
}

/**
 * Media fields for an inbound `type: "image"` message — `id`/`mime_type`
 * from Meta's Media object, and `caption` if the sender attached one. Null
 * for every other message type. Video/audio/document support is a later
 * step — deliberately not handled here yet.
 */
export function extractInboundImageMedia(message: MetaWebhookMessage): InboundImageMedia | null {
  if (message.type !== 'image' || !message.image) return null;
  return {
    mediaId: message.image.id ?? null,
    mimeType: message.image.mime_type ?? null,
    caption: message.image.caption ?? null,
  };
}

export interface InboundAudioMedia {
  mediaId: string | null;
  mimeType: string | null;
  caption: string | null;
}

/**
 * Media fields for an inbound `type: "audio"` message — `id`/`mime_type`
 * from Meta's Media object. `caption` is always null in practice (Meta's
 * audio object has no caption field — audio/voice messages cannot carry
 * one) but is still surfaced defensively for shape-parity with
 * extractInboundImageMedia. Null for every other message type.
 */
export function extractInboundAudioMedia(message: MetaWebhookMessage): InboundAudioMedia | null {
  if (message.type !== 'audio' || !message.audio) return null;
  return {
    mediaId: message.audio.id ?? null,
    mimeType: message.audio.mime_type ?? null,
    caption: message.audio.caption ?? null,
  };
}

export interface AccountUpdateEvent {
  event: string;
  wabaId: string | null;
}

/**
 * Extracts `field: "account_update"` changes — the documented completion
 * signal for the Meta-hosted Embedded Signup link (Meta delivers a
 * `PARTNER_ADDED` event here once a customer grants this platform partner
 * access to their WABA; there is no postMessage-delivered code in this
 * flow). Best-effort/defensive: the exact payload shape for `waba_id` has
 * varied across Meta's own documentation, so both `value.waba_info.waba_id`
 * and a top-level `value.waba_id` are checked.
 */
export function extractAccountUpdateEvents(payload: unknown): AccountUpdateEvent[] {
  const events: AccountUpdateEvent[] = [];
  for (const change of extractChanges(payload)) {
    if (change.field !== 'account_update' || !change.value?.event) continue;
    events.push({
      event: change.value.event,
      wabaId: change.value.waba_info?.waba_id ?? change.value.waba_id ?? null,
    });
  }
  return events;
}

export interface TemplateStatusUpdateEvent {
  wabaId: string | null;
  metaTemplateId: string | null;
  name: string | null;
  language: string | null;
  event: string;
  reason: string | null;
}

interface MetaWebhookTemplateStatusValue {
  event?: string;
  message_template_id?: number | string;
  message_template_name?: string;
  message_template_language?: string;
  reason?: string;
}

/**
 * Meta reports "no reason" as the literal string `"NONE"` (sometimes
 * lowercase) rather than omitting the field — normalized here, the same way
 * meta-graph-client.ts normalizes `rejected_reason` from the REST API, so a
 * webhook-driven status update never stores the fake string "NONE" as a
 * template's statusReason either.
 */
function normalizeMetaReason(reason: string | undefined): string | null {
  const trimmed = reason?.trim();
  return trimmed && trimmed.toUpperCase() !== 'NONE' ? trimmed : null;
}

/**
 * Extracts `field: "message_template_status_update"` changes — Meta's
 * webhook signal that a template moved to APPROVED/REJECTED/PAUSED/DISABLED
 * (or back to PENDING). Unlike `account_update`/inbound-message changes,
 * this event carries no `waba_id` inside `value` — the owning WABA is the
 * *entry's* id (`entry[].id`), so this iterates entries directly rather
 * than going through `extractChanges` (which flattens changes and loses
 * that association).
 */
export function extractTemplateStatusUpdateEvents(payload: unknown): TemplateStatusUpdateEvent[] {
  const shape = payload as MetaWebhookPayloadShape;
  const events: TemplateStatusUpdateEvent[] = [];
  if (!shape || typeof shape !== 'object' || !Array.isArray(shape.entry)) return events;

  for (const entry of shape.entry) {
    if (!Array.isArray(entry?.changes)) continue;
    for (const change of entry.changes) {
      if (change?.field !== 'message_template_status_update') continue;
      const value = change.value as unknown as MetaWebhookTemplateStatusValue | undefined;
      if (!value?.event) continue;
      events.push({
        wabaId: entry.id ?? null,
        metaTemplateId: value.message_template_id != null ? String(value.message_template_id) : null,
        name: value.message_template_name ?? null,
        language: value.message_template_language ?? null,
        event: value.event,
        reason: normalizeMetaReason(value.reason),
      });
    }
  }
  return events;
}

export function timestampToDate(timestamp: string | undefined): Date {
  if (!timestamp) return new Date();
  const seconds = Number(timestamp);
  if (!Number.isFinite(seconds)) return new Date();
  return new Date(seconds * 1000);
}
