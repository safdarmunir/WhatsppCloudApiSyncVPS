/**
 * LOCAL DEVELOPMENT / TESTING ONLY — wired in only when META_GRAPH_MOCK=true
 * (see whatsapp.module.ts), which env.ts rejects outright whenever
 * NODE_ENV=production. Never imported or active in a production build path.
 *
 * Wraps a real MetaGraphClient and intercepts only `deleteTemplate` and the
 * two send calls, and only when they are called with the exact fake access
 * token the local WhatsApp test seed uses
 * (packages/database/src/seed-local-whatsapp-test.ts).
 * Every other method, and deleteTemplate for any other (real) token, is
 * delegated straight through to the real client unchanged — this exists so
 * the Templates page's Meta-aware delete flow can be exercised against a
 * seeded dummy connection without ever making a real Graph API call, while
 * every real WhatsApp connection keeps talking to the real Meta API exactly
 * as before.
 */
import type {
  CreateTemplatePayload,
  CreatedTemplateResult,
  DeleteTemplatePayload,
  ExchangedToken,
  MediaFile,
  MetaGraphClient,
  PhoneNumberDetails,
  RemoteTemplate,
  SendMessageResult,
  TemplateMessagePayload,
  UploadableFile,
  UploadedMedia,
} from './meta-graph-client';

/** Must match the token packages/database/src/seed-local-whatsapp-test.ts encrypts onto the dummy connection. Never a real Meta credential. */
export const LOCAL_TEST_ACCESS_TOKEN = 'local-test-token';

/**
 * A fake provider message id, shaped like Meta's. Distinct per call, because
 * Message carries a unique (organization, company, metaMessageId) index — a
 * constant would make the second local send fail.
 */
function localFakeMessageId(): string {
  return `wamid.local-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export class LocalMockAwareMetaGraphClient implements MetaGraphClient {
  public constructor(private readonly real: MetaGraphClient) {}

  public getPhoneNumberDetails(phoneNumberId: string, accessToken: string): Promise<PhoneNumberDetails> {
    return this.real.getPhoneNumberDetails(phoneNumberId, accessToken);
  }

  public exchangeCodeForToken(code: string): Promise<ExchangedToken> {
    return this.real.exchangeCodeForToken(code);
  }

  public listTemplates(wabaId: string, accessToken: string): Promise<RemoteTemplate[]> {
    return this.real.listTemplates(wabaId, accessToken);
  }

  /**
   * Intercepted for the seeded dummy connection only, so local review of
   * Inbox replies, template sends and automations can run end to end without
   * a real WABA. Every real token still goes to Meta unchanged.
   */
  public async sendTemplateMessage(
    phoneNumberId: string,
    accessToken: string,
    payload: TemplateMessagePayload,
  ): Promise<SendMessageResult> {
    if (accessToken === LOCAL_TEST_ACCESS_TOKEN) {
      return { metaMessageId: localFakeMessageId() };
    }
    return this.real.sendTemplateMessage(phoneNumberId, accessToken, payload);
  }

  public async sendTextMessage(
    phoneNumberId: string,
    accessToken: string,
    to: string,
    body: string,
  ): Promise<SendMessageResult> {
    if (accessToken === LOCAL_TEST_ACCESS_TOKEN) {
      return { metaMessageId: localFakeMessageId() };
    }
    return this.real.sendTextMessage(phoneNumberId, accessToken, to, body);
  }

  public uploadMedia(phoneNumberId: string, accessToken: string, file: UploadableFile): Promise<UploadedMedia> {
    return this.real.uploadMedia(phoneNumberId, accessToken, file);
  }

  public sendImageMessage(
    phoneNumberId: string,
    accessToken: string,
    to: string,
    mediaId: string,
    caption?: string | null,
  ): Promise<SendMessageResult> {
    return this.real.sendImageMessage(phoneNumberId, accessToken, to, mediaId, caption);
  }

  public sendAudioMessage(
    phoneNumberId: string,
    accessToken: string,
    to: string,
    mediaId: string,
  ): Promise<SendMessageResult> {
    return this.real.sendAudioMessage(phoneNumberId, accessToken, to, mediaId);
  }

  public listPhoneNumbers(wabaId: string, accessToken: string): Promise<PhoneNumberDetails[]> {
    return this.real.listPhoneNumbers(wabaId, accessToken);
  }

  public subscribeAppToWaba(wabaId: string, accessToken: string): Promise<void> {
    return this.real.subscribeAppToWaba(wabaId, accessToken);
  }

  public registerPhoneNumber(phoneNumberId: string, accessToken: string, pin: string): Promise<void> {
    return this.real.registerPhoneNumber(phoneNumberId, accessToken, pin);
  }

  public createTemplate(
    wabaId: string,
    accessToken: string,
    payload: CreateTemplatePayload,
  ): Promise<CreatedTemplateResult> {
    return this.real.createTemplate(wabaId, accessToken, payload);
  }

  public getTemplate(templateId: string, accessToken: string): Promise<RemoteTemplate> {
    return this.real.getTemplate(templateId, accessToken);
  }

  public async deleteTemplate(
    wabaId: string,
    accessToken: string,
    payload: DeleteTemplatePayload,
  ): Promise<void> {
    if (accessToken === LOCAL_TEST_ACCESS_TOKEN) {
      // Simulate exactly what a successful real deletion looks like from
      // the caller's side (templates.service.ts): resolve with no error.
      // Never touches the network.
      return;
    }
    return this.real.deleteTemplate(wabaId, accessToken, payload);
  }

  public getMedia(mediaId: string, accessToken: string): Promise<MediaFile> {
    return this.real.getMedia(mediaId, accessToken);
  }
}
