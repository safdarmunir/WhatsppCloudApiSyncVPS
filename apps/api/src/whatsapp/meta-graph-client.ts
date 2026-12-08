/**
 * Thin, injectable wrapper around the WhatsApp Cloud API calls the platform
 * needs. Kept as an interface + token so tests can substitute a fake
 * implementation, and so the manual-setup, Embedded Signup, template, and
 * messaging paths all share exactly one Meta client rather than each
 * growing its own ad hoc fetch logic.
 */
export interface PhoneNumberDetails {
  id: string;
  displayPhoneNumber?: string;
  verifiedName?: string;
  qualityRating?: string;
}

export interface ExchangedToken {
  accessToken: string;
  tokenType?: string;
  expiresInSeconds?: number;
}

export interface RemoteTemplate {
  id: string;
  name: string;
  language: string;
  category?: string;
  status?: string;
  /** Raw Meta `components` array — the exact shape a send request reuses. */
  components: unknown;
  /** Meta's rejection reason, when `status` is `REJECTED`. */
  rejectedReason?: string;
}

export interface CreateTemplatePayload {
  name: string;
  language: string;
  category: string;
  /** Meta's own uppercase HEADER/BODY/FOOTER/BUTTONS component definition array. */
  components: unknown[];
}

export interface CreatedTemplateResult {
  id: string;
  status?: string;
  category?: string;
}

export interface DeleteTemplatePayload {
  name: string;
  /**
   * Meta's assigned id for one specific name+language variant. Passed as
   * `hsm_id` so the delete is scoped to just this row — omitting it would
   * delete every language variant sharing `name` on the WABA, which could
   * silently take out a sibling local row's Meta template too.
   */
  templateId: string;
}

export interface SendMessageResult {
  metaMessageId: string;
}

export interface MediaFile {
  data: Buffer;
  mimeType?: string;
}

export interface UploadableFile {
  buffer: Buffer;
  mimeType: string;
}

export interface UploadedMedia {
  mediaId: string;
}

export interface TemplateMessagePayload {
  to: string;
  templateName: string;
  language: string;
  /** Pre-built Meta `template.components` array, or omitted for a template with no variables. */
  components?: unknown[];
}

export interface MetaGraphClient {
  getPhoneNumberDetails(phoneNumberId: string, accessToken: string): Promise<PhoneNumberDetails>;
  /** Exchanges a Facebook Login for Business authorization code for an access token. */
  exchangeCodeForToken(code: string): Promise<ExchangedToken>;
  /** Lists every template on a WABA, following pagination. */
  listTemplates(wabaId: string, accessToken: string): Promise<RemoteTemplate[]>;
  sendTemplateMessage(
    phoneNumberId: string,
    accessToken: string,
    payload: TemplateMessagePayload,
  ): Promise<SendMessageResult>;
  sendTextMessage(
    phoneNumberId: string,
    accessToken: string,
    to: string,
    body: string,
  ): Promise<SendMessageResult>;
  /**
   * Uploads a media file (e.g. an outgoing image) to `/{phone-number-id}/media`
   * so it can be referenced by id in a subsequent `sendImageMessage` call.
   * The file bytes are sent straight through — never written to disk or a
   * database, and never persisted beyond this call.
   */
  uploadMedia(phoneNumberId: string, accessToken: string, file: UploadableFile): Promise<UploadedMedia>;
  /** Sends a previously-uploaded media object (by its Meta media id) as an outgoing image message, with an optional caption. */
  sendImageMessage(
    phoneNumberId: string,
    accessToken: string,
    to: string,
    mediaId: string,
    caption?: string | null,
  ): Promise<SendMessageResult>;
  /**
   * Sends a previously-uploaded media object (by its Meta media id) as an
   * outgoing audio/voice message. Unlike sendImageMessage, there is no
   * caption parameter — Meta's audio message object has no caption field;
   * audio/voice messages cannot carry one.
   */
  sendAudioMessage(phoneNumberId: string, accessToken: string, to: string, mediaId: string): Promise<SendMessageResult>;
  /**
   * Lists every phone number registered on a WABA. Used by the Meta-hosted
   * Embedded Signup flow (no per-customer code/token is issued there) to
   * both discover the phone number and — just as importantly — confirm the
   * caller's token actually has access to this WABA at all before anything
   * is trusted or persisted.
   */
  listPhoneNumbers(wabaId: string, accessToken: string): Promise<PhoneNumberDetails[]>;
  /** Subscribes this app to receive webhook events for a WABA. */
  subscribeAppToWaba(wabaId: string, accessToken: string): Promise<void>;
  /**
   * Registers a phone number for Cloud API messaging and sets its two-step
   * verification PIN in the same call (`POST /{phone-number-id}/register`).
   * Required before a freshly Embedded-Signed-up number can send/receive —
   * this is the exact manual step the Hosted Embedded Signup automation
   * replaces. Calling it again on an already-registered number is expected
   * to be safe from Meta's side; callers additionally treat Meta's own
   * "already registered" error as a non-fatal, idempotent outcome (see
   * WhatsAppConnectionService.completeHostedEmbeddedSignup).
   */
  registerPhoneNumber(phoneNumberId: string, accessToken: string, pin: string): Promise<void>;
  /** Submits a new template definition to Meta for review (`POST /{waba_id}/message_templates`). */
  createTemplate(wabaId: string, accessToken: string, payload: CreateTemplatePayload): Promise<CreatedTemplateResult>;
  /** Fetches a single template's current review status/components by its Meta-assigned id — used to refresh status after creation. */
  getTemplate(templateId: string, accessToken: string): Promise<RemoteTemplate>;
  /**
   * Deletes one template name+language variant from a WABA
   * (`DELETE /{waba_id}/message_templates?name=...&hsm_id=...`). Meta only
   * exposes deletion at the WABA level, never `DELETE /{template-id}`
   * directly, so this — unlike getTemplate — needs the owning wabaId too.
   */
  deleteTemplate(wabaId: string, accessToken: string, payload: DeleteTemplatePayload): Promise<void>;
  /**
   * Downloads a media object (e.g. an inbound image) by its Meta media id:
   * looks up the temporary CDN URL via `GET /{media-id}`, then downloads
   * the bytes from that URL with the same bearer token. The temporary URL
   * itself is never returned — only the downloaded bytes and mime type.
   */
  getMedia(mediaId: string, accessToken: string): Promise<MediaFile>;
}

export const META_GRAPH_CLIENT = Symbol('META_GRAPH_CLIENT');

/**
 * Synthetic status codes for failures that never reached Meta, so every
 * caller can classify retryability from `statusCode` alone rather than
 * sniffing error shapes (see isRetryableMetaError).
 */
export const META_TIMEOUT_STATUS = 504;
export const META_NETWORK_STATUS = 503;

/** Every Meta HTTP call is bounded by this. Chosen to sit well inside the campaign tick interval. */
export const META_REQUEST_TIMEOUT_MS = 15_000;
/** Media transfers move real bytes and legitimately take longer than a JSON call. */
export const META_MEDIA_TIMEOUT_MS = 60_000;
/**
 * Phone-number registration (`POST /{phone-number-id}/register`) is slow on
 * Meta's side and must not be cut short: Meta can finish registering — and
 * set the two-step-verification PIN — after a client-side abort, so a retry
 * (which generates a different PIN) then fails with #133005 "Two step
 * verification PIN Mismatch". Before META_REQUEST_TIMEOUT_MS existed this
 * call had no timeout of its own, leaving only Node fetch's default 300s
 * headers timeout; this restores that ceiling while keeping the classified
 * timeout error.
 */
export const META_REGISTER_TIMEOUT_MS = 300_000;

export class MetaApiError extends Error {
  public constructor(
    message: string,
    public readonly statusCode: number,
    /** Meta's `error.error_subcode`, when present — lets a caller distinguish e.g. "already deleted" from a real failure without parsing message text. */
    public readonly errorSubcode?: number,
  ) {
    super(message);
    this.name = 'MetaApiError';
  }

  public get isTimeout(): boolean {
    return this.statusCode === META_TIMEOUT_STATUS;
  }
}

/**
 * Single classification point for "should this be tried again?".
 *
 * Retryable — the request may succeed unchanged later:
 *   408/504 timeout, 503 network failure, 429 rate limit, and any 5xx.
 * Non-retryable — the request is wrong and will stay wrong:
 *   400 bad request, 401/403 auth/permission, 404 unknown object, 413 too
 *   large, 422. Retrying these burns Meta quota and delays the campaign for
 *   no possible benefit.
 *
 * An unknown/non-Meta error is treated as retryable: a transient bug or a
 * DNS blip is far more likely than a permanently-invalid request, and the
 * attempt budget bounds the cost either way.
 */
export function isRetryableMetaError(error: unknown): boolean {
  if (!(error instanceof MetaApiError)) return true;
  const status = error.statusCode;
  if (status === 429 || status === 408) return true;
  if (status >= 500) return true;
  if (status >= 400) return false;
  return true;
}

/**
 * Meta's documented rate-limit backoff hint, when it sends one. Returns
 * seconds, or null when the caller should use its own backoff schedule.
 */
export function metaRetryAfterSeconds(error: unknown): number | null {
  if (!(error instanceof MetaApiError)) return null;
  return error.statusCode === 429 ? 60 : null;
}

/**
 * The one place every Meta HTTP call goes through.
 *
 * Before this, no call had a timeout: a hung Meta connection held an API
 * request (and its Prisma connection) open indefinitely, and in the worker
 * it occupied a dispatch slot forever because BullMQ keeps renewing the lock
 * of a handler that is still "running". AbortSignal.timeout turns that into
 * a bounded, classifiable failure that retry/backoff can act on.
 */
async function metaFetch(
  input: string | URL,
  init: RequestInit = {},
  timeoutMs: number = META_REQUEST_TIMEOUT_MS,
): Promise<Response> {
  try {
    return await fetch(input, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    // Never include the URL (it can carry the app secret) or the init
    // (headers carry the bearer token) in the message.
    const name = error instanceof Error ? error.name : '';
    if (name === 'TimeoutError' || name === 'AbortError') {
      throw new MetaApiError(
        `Meta did not respond within ${Math.round(timeoutMs / 1000)}s.`,
        META_TIMEOUT_STATUS,
      );
    }
    throw new MetaApiError('Could not reach Meta.', META_NETWORK_STATUS);
  }
}

interface MetaGraphErrorBody {
  error?: { message?: string; error_subcode?: number };
}

/**
 * Meta's WhatsApp Cloud API reports "no reason" as the literal string
 * `"NONE"` (sometimes lowercase) rather than omitting the field — normalized
 * here, at the one place Meta's raw wire format enters our domain types, so
 * every caller (sync, refresh) sees a real `undefined` instead of a fake
 * reason string. The other entry point for a status reason — the
 * `message_template_status_update` webhook — normalizes its own `reason`
 * field the same way in webhook-payload.ts.
 */
function normalizeMetaReason(reason: string | undefined): string | undefined {
  const trimmed = reason?.trim();
  return trimmed && trimmed.toUpperCase() !== 'NONE' ? trimmed : undefined;
}

interface MetaGraphPhoneNumberBody {
  id?: string;
  display_phone_number?: string;
  verified_name?: string;
  quality_rating?: string;
}

interface MetaGraphTokenExchangeBody {
  access_token?: string;
  token_type?: string;
  expires_in?: number;
}

interface MetaGraphTemplateBody {
  id?: string;
  name?: string;
  language?: string;
  category?: string;
  status?: string;
  components?: unknown;
  rejected_reason?: string;
}

interface MetaGraphTemplateListBody {
  data?: MetaGraphTemplateBody[];
  paging?: { next?: string };
}

interface MetaGraphCreateTemplateBody {
  id?: string;
  status?: string;
  category?: string;
}

interface MetaGraphSingleTemplateBody {
  id?: string;
  name?: string;
  language?: string;
  category?: string;
  status?: string;
  components?: unknown;
  rejected_reason?: string;
}

interface MetaGraphSendMessageBody {
  messages?: Array<{ id?: string }>;
}

interface MetaGraphPhoneNumberListBody {
  data?: MetaGraphPhoneNumberBody[];
  paging?: { next?: string };
}

interface MetaGraphMediaBody {
  url?: string;
  mime_type?: string;
}

interface MetaGraphUploadMediaBody {
  id?: string;
}

export interface HttpMetaGraphClientConfig {
  graphApiVersion: string;
  appId: string;
  appSecret: string;
}

async function readJsonError(response: Response): Promise<string> {
  const errorBody = (await response.json().catch(() => null)) as MetaGraphErrorBody | null;
  return errorBody?.error?.message ?? `Meta API request failed with status ${response.status}`;
}

/** Same as readJsonError, but also surfaces error_subcode for callers that need to distinguish specific Meta error conditions (e.g. deleteTemplate's idempotent "already gone" case). */
async function readJsonErrorDetails(response: Response): Promise<{ message: string; errorSubcode?: number }> {
  const errorBody = (await response.json().catch(() => null)) as MetaGraphErrorBody | null;
  return {
    message: errorBody?.error?.message ?? `Meta API request failed with status ${response.status}`,
    errorSubcode: errorBody?.error?.error_subcode,
  };
}

export class HttpMetaGraphClient implements MetaGraphClient {
  public constructor(private readonly config: HttpMetaGraphClientConfig) {}

  public async getPhoneNumberDetails(
    phoneNumberId: string,
    accessToken: string,
  ): Promise<PhoneNumberDetails> {
    const url = `https://graph.facebook.com/${this.config.graphApiVersion}/${encodeURIComponent(
      phoneNumberId,
    )}?fields=display_phone_number,verified_name,quality_rating`;

    // Never log `accessToken` or the response body — both can contain or
    // reveal Meta-side account details tied to a live credential.
    const response = await metaFetch(url, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });

    if (!response.ok) {
      throw new MetaApiError(await readJsonError(response), response.status);
    }

    const body = (await response.json()) as MetaGraphPhoneNumberBody;
    return {
      id: body.id ?? phoneNumberId,
      displayPhoneNumber: body.display_phone_number,
      verifiedName: body.verified_name,
      qualityRating: body.quality_rating,
    };
  }

  public async exchangeCodeForToken(code: string): Promise<ExchangedToken> {
    if (!this.config.appId || !this.config.appSecret) {
      throw new MetaApiError('Meta Embedded Signup is not configured on this server.', 500);
    }

    const url = new URL(
      `https://graph.facebook.com/${this.config.graphApiVersion}/oauth/access_token`,
    );
    url.searchParams.set('client_id', this.config.appId);
    url.searchParams.set('client_secret', this.config.appSecret);
    url.searchParams.set('code', code);

    // Never log the code, the URL (it carries the app secret as a query
    // param), or the response body — all can contain or reveal credentials.
    const response = await metaFetch(url);

    if (!response.ok) {
      throw new MetaApiError(await readJsonError(response), response.status);
    }

    const body = (await response.json()) as MetaGraphTokenExchangeBody;
    if (!body.access_token) {
      throw new MetaApiError('Meta token exchange response did not include an access token.', 502);
    }

    return {
      accessToken: body.access_token,
      tokenType: body.token_type,
      expiresInSeconds: body.expires_in,
    };
  }

  public async listTemplates(wabaId: string, accessToken: string): Promise<RemoteTemplate[]> {
    const templates: RemoteTemplate[] = [];
    let url: string | null =
      `https://graph.facebook.com/${this.config.graphApiVersion}/${encodeURIComponent(wabaId)}` +
      '/message_templates?fields=id,name,language,category,status,components,rejected_reason&limit=100';

    // Meta paginates; follow paging.next until exhausted. Bounded so a
    // misbehaving/malicious response can never loop forever.
    for (let page = 0; url && page < 50; page += 1) {
      const response: Response = await metaFetch(url, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (!response.ok) {
        throw new MetaApiError(await readJsonError(response), response.status);
      }
      const body = (await response.json()) as MetaGraphTemplateListBody;
      for (const item of body.data ?? []) {
        templates.push({
          id: item.id ?? '',
          name: item.name ?? '',
          language: item.language ?? '',
          category: item.category,
          status: item.status,
          components: item.components ?? [],
          rejectedReason: normalizeMetaReason(item.rejected_reason),
        });
      }
      url = body.paging?.next ?? null;
    }

    return templates;
  }

  public async sendTemplateMessage(
    phoneNumberId: string,
    accessToken: string,
    payload: TemplateMessagePayload,
  ): Promise<SendMessageResult> {
    return this.postMessage(phoneNumberId, accessToken, {
      messaging_product: 'whatsapp',
      to: payload.to,
      type: 'template',
      template: {
        name: payload.templateName,
        language: { code: payload.language },
        ...(payload.components && payload.components.length > 0
          ? { components: payload.components }
          : {}),
      },
    });
  }

  public async sendTextMessage(
    phoneNumberId: string,
    accessToken: string,
    to: string,
    body: string,
  ): Promise<SendMessageResult> {
    return this.postMessage(phoneNumberId, accessToken, {
      messaging_product: 'whatsapp',
      to,
      type: 'text',
      text: { body },
    });
  }

  public async sendImageMessage(
    phoneNumberId: string,
    accessToken: string,
    to: string,
    mediaId: string,
    caption?: string | null,
  ): Promise<SendMessageResult> {
    return this.postMessage(phoneNumberId, accessToken, {
      messaging_product: 'whatsapp',
      to,
      type: 'image',
      image: caption ? { id: mediaId, caption } : { id: mediaId },
    });
  }

  public async sendAudioMessage(
    phoneNumberId: string,
    accessToken: string,
    to: string,
    mediaId: string,
  ): Promise<SendMessageResult> {
    return this.postMessage(phoneNumberId, accessToken, {
      messaging_product: 'whatsapp',
      to,
      type: 'audio',
      audio: { id: mediaId },
    });
  }

  public async listPhoneNumbers(wabaId: string, accessToken: string): Promise<PhoneNumberDetails[]> {
    const numbers: PhoneNumberDetails[] = [];
    let url: string | null =
      `https://graph.facebook.com/${this.config.graphApiVersion}/${encodeURIComponent(wabaId)}` +
      '/phone_numbers?fields=id,display_phone_number,verified_name,quality_rating&limit=100';

    // Bounded pagination — same rationale as listTemplates.
    for (let page = 0; url && page < 50; page += 1) {
      const response: Response = await metaFetch(url, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (!response.ok) {
        throw new MetaApiError(await readJsonError(response), response.status);
      }
      const body = (await response.json()) as MetaGraphPhoneNumberListBody;
      for (const item of body.data ?? []) {
        numbers.push({
          id: item.id ?? '',
          displayPhoneNumber: item.display_phone_number,
          verifiedName: item.verified_name,
          qualityRating: item.quality_rating,
        });
      }
      url = body.paging?.next ?? null;
    }

    return numbers;
  }

  public async registerPhoneNumber(phoneNumberId: string, accessToken: string, pin: string): Promise<void> {
    const url = `https://graph.facebook.com/${this.config.graphApiVersion}/${encodeURIComponent(phoneNumberId)}/register`;

    // Never log `pin` or `accessToken` — both are live credentials.
    const response = await metaFetch(
      url,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ messaging_product: 'whatsapp', pin }),
      },
      META_REGISTER_TIMEOUT_MS,
    );

    if (!response.ok) {
      throw new MetaApiError(await readJsonError(response), response.status);
    }
  }

  public async createTemplate(
    wabaId: string,
    accessToken: string,
    payload: CreateTemplatePayload,
  ): Promise<CreatedTemplateResult> {
    const url = `https://graph.facebook.com/${this.config.graphApiVersion}/${encodeURIComponent(wabaId)}/message_templates`;

    // Never log `body` (the full template text/examples) or accessToken.
    const response = await metaFetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: payload.name,
        language: payload.language,
        category: payload.category,
        components: payload.components,
      }),
    });

    if (!response.ok) {
      throw new MetaApiError(await readJsonError(response), response.status);
    }

    const body = (await response.json()) as MetaGraphCreateTemplateBody;
    if (!body.id) {
      throw new MetaApiError('Meta did not return a template id.', 502);
    }
    return { id: body.id, status: body.status, category: body.category };
  }

  public async getTemplate(templateId: string, accessToken: string): Promise<RemoteTemplate> {
    const url =
      `https://graph.facebook.com/${this.config.graphApiVersion}/${encodeURIComponent(templateId)}` +
      '?fields=id,name,language,category,status,components,rejected_reason';

    const response = await metaFetch(url, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });

    if (!response.ok) {
      throw new MetaApiError(await readJsonError(response), response.status);
    }

    const body = (await response.json()) as MetaGraphSingleTemplateBody;
    return {
      id: body.id ?? templateId,
      name: body.name ?? '',
      language: body.language ?? '',
      category: body.category,
      status: body.status,
      components: body.components ?? [],
      rejectedReason: normalizeMetaReason(body.rejected_reason),
    };
  }

  public async deleteTemplate(
    wabaId: string,
    accessToken: string,
    payload: DeleteTemplatePayload,
  ): Promise<void> {
    const url = new URL(
      `https://graph.facebook.com/${this.config.graphApiVersion}/${encodeURIComponent(wabaId)}/message_templates`,
    );
    url.searchParams.set('name', payload.name);
    url.searchParams.set('hsm_id', payload.templateId);

    // Never log accessToken.
    const response = await metaFetch(url, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${accessToken}` },
    });

    if (!response.ok) {
      const { message, errorSubcode } = await readJsonErrorDetails(response);
      throw new MetaApiError(message, response.status, errorSubcode);
    }
  }

  public async subscribeAppToWaba(wabaId: string, accessToken: string): Promise<void> {
    const url = `https://graph.facebook.com/${this.config.graphApiVersion}/${encodeURIComponent(wabaId)}/subscribed_apps`;

    // Never log accessToken. No body needed — this subscribes the app
    // identified by the token's grant to receive webhook events for this
    // WABA, delivered to whatever callback URL is already configured at the
    // App level (see docs/AUDIT_AND_BUILD_PLAN.md — one platform-level
    // webhook endpoint, not a per-WABA URL).
    const response = await metaFetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}` },
    });

    if (!response.ok) {
      throw new MetaApiError(await readJsonError(response), response.status);
    }
  }

  public async getMedia(mediaId: string, accessToken: string): Promise<MediaFile> {
    const lookupUrl = `https://graph.facebook.com/${this.config.graphApiVersion}/${encodeURIComponent(mediaId)}`;

    // Never log accessToken. The response's `url` is a short-lived,
    // CDN-hosted link — held only in this local variable, never persisted
    // or returned to any caller.
    const lookupResponse = await metaFetch(lookupUrl, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!lookupResponse.ok) {
      throw new MetaApiError(await readJsonError(lookupResponse), lookupResponse.status);
    }
    const lookupBody = (await lookupResponse.json()) as MetaGraphMediaBody;
    if (!lookupBody.url) {
      throw new MetaApiError('Meta did not return a media URL.', 502);
    }

    // Downloading the actual bytes from Meta's CDN also requires the same
    // bearer token — an unauthenticated request to this URL is rejected.
    const fileResponse = await metaFetch(
      lookupBody.url,
      { headers: { Authorization: `Bearer ${accessToken}` } },
      META_MEDIA_TIMEOUT_MS,
    );
    if (!fileResponse.ok) {
      throw new MetaApiError(await readJsonError(fileResponse), fileResponse.status);
    }

    const arrayBuffer = await fileResponse.arrayBuffer();
    return { data: Buffer.from(arrayBuffer), mimeType: lookupBody.mime_type };
  }

  public async uploadMedia(phoneNumberId: string, accessToken: string, file: UploadableFile): Promise<UploadedMedia> {
    const url = `https://graph.facebook.com/${this.config.graphApiVersion}/${encodeURIComponent(phoneNumberId)}/media`;

    const form = new FormData();
    form.append('messaging_product', 'whatsapp');
    form.append('type', file.mimeType);
    form.append('file', new Blob([file.buffer], { type: file.mimeType }));

    // Never log accessToken. The file bytes are streamed straight through
    // to Meta and never written to disk or a database on our side.
    const response = await metaFetch(
      url,
      { method: 'POST', headers: { Authorization: `Bearer ${accessToken}` }, body: form },
      META_MEDIA_TIMEOUT_MS,
    );

    if (!response.ok) {
      throw new MetaApiError(await readJsonError(response), response.status);
    }

    const body = (await response.json()) as MetaGraphUploadMediaBody;
    if (!body.id) {
      throw new MetaApiError('Meta did not return a media id.', 502);
    }
    return { mediaId: body.id };
  }

  private async postMessage(
    phoneNumberId: string,
    accessToken: string,
    body: unknown,
  ): Promise<SendMessageResult> {
    const url = `https://graph.facebook.com/${this.config.graphApiVersion}/${encodeURIComponent(phoneNumberId)}/messages`;

    // Never log `body` (may embed customer message text/PII) or accessToken.
    const response = await metaFetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

    if (!response.ok) {
      throw new MetaApiError(await readJsonError(response), response.status);
    }

    const responseBody = (await response.json()) as MetaGraphSendMessageBody;
    const metaMessageId = responseBody.messages?.[0]?.id;
    if (!metaMessageId) {
      throw new MetaApiError('Meta send response did not include a message id.', 502);
    }
    return { metaMessageId };
  }
}
