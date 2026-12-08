import { randomUUID } from 'node:crypto';
import type {
  CreatedTemplateResult,
  DeleteTemplatePayload,
  ExchangedToken,
  MediaFile,
  MetaGraphClient,
  PhoneNumberDetails,
  RemoteTemplate,
  SendMessageResult,
  UploadedMedia,
} from '../src/whatsapp/meta-graph-client';
import { MetaApiError } from '../src/whatsapp/meta-graph-client';

/**
 * Shared in-memory MetaGraphClient double. Never calls graph.facebook.com.
 *
 * Manual WhatsApp setup now verifies ownership with Meta before persisting
 * anything (the cross-tenant connection-hijack fix), so any test that saves
 * a manual connection must inject this — otherwise the suite would make
 * real network calls with fake credentials.
 *
 * Model it like Meta does: a WABA owns a set of phone numbers, and a token
 * grants access to a set of WABAs. `registerWaba` wires up the happy path;
 * the `*ShouldFail` switches reproduce the unhappy ones.
 */
export class FakeMetaGraphClient implements MetaGraphClient {
  /** wabaId -> phone numbers Meta reports as belonging to it. */
  public readonly wabaPhoneNumbers = new Map<string, PhoneNumberDetails[]>();
  /** Tokens Meta will reject outright, as if unauthorized. */
  public readonly unauthorizedTokens = new Set<string>();
  /** WABA ids Meta will report as inaccessible to any token. */
  public readonly inaccessibleWabas = new Set<string>();

  public listPhoneNumbersCalls: Array<{ wabaId: string; accessToken: string }> = [];
  public phoneDetailCalls: Array<{ phoneNumberId: string; accessToken: string }> = [];

  /** Registers a WABA that owns `phoneNumberIds`, reachable by any non-rejected token. */
  public registerWaba(wabaId: string, phoneNumberIds: string[]): void {
    this.wabaPhoneNumbers.set(
      wabaId,
      phoneNumberIds.map((id) => ({
        id,
        displayPhoneNumber: '+1 555-0100',
        verifiedName: 'Acme Test Business',
        qualityRating: 'GREEN',
      })),
    );
  }

  private assertTokenAllowed(accessToken: string): void {
    if (this.unauthorizedTokens.has(accessToken)) {
      throw new MetaApiError('Invalid OAuth access token.', 401);
    }
  }

  public async listPhoneNumbers(
    wabaId: string,
    accessToken: string,
  ): Promise<PhoneNumberDetails[]> {
    this.listPhoneNumbersCalls.push({ wabaId, accessToken });
    this.assertTokenAllowed(accessToken);
    if (this.inaccessibleWabas.has(wabaId)) {
      throw new MetaApiError('Unsupported get request. Object does not exist.', 404);
    }
    const numbers = this.wabaPhoneNumbers.get(wabaId);
    if (!numbers) {
      throw new MetaApiError('Unsupported get request. Object does not exist.', 404);
    }
    return numbers;
  }

  public async getPhoneNumberDetails(
    phoneNumberId: string,
    accessToken: string,
  ): Promise<PhoneNumberDetails> {
    this.phoneDetailCalls.push({ phoneNumberId, accessToken });
    this.assertTokenAllowed(accessToken);
    for (const numbers of this.wabaPhoneNumbers.values()) {
      const match = numbers.find((candidate) => candidate.id === phoneNumberId);
      if (match) return match;
    }
    throw new MetaApiError('Unsupported get request. Object does not exist.', 404);
  }

  public async exchangeCodeForToken(): Promise<ExchangedToken> {
    return { accessToken: 'FAKE-EXCHANGED-TOKEN' };
  }

  public async subscribeAppToWaba(): Promise<void> {
    // no-op
  }

  public async registerPhoneNumber(): Promise<void> {
    // no-op
  }

  public async listTemplates(): Promise<RemoteTemplate[]> {
    return [];
  }

  /**
   * A distinct id per send. Message carries
   * `@@unique([organizationId, companyId, metaMessageId])`, so returning a
   * constant made the *second* outbound send in any workspace fail with a
   * P2002 — which silently limited every suite to one send per workspace.
   */
  public async sendTemplateMessage(): Promise<SendMessageResult> {
    return { metaMessageId: `wamid.fake-${randomUUID()}` };
  }

  public async sendTextMessage(): Promise<SendMessageResult> {
    return { metaMessageId: `wamid.fake-${randomUUID()}` };
  }

  public async sendImageMessage(): Promise<SendMessageResult> {
    return { metaMessageId: `wamid.fake-${randomUUID()}` };
  }

  public async sendAudioMessage(): Promise<SendMessageResult> {
    return { metaMessageId: `wamid.fake-${randomUUID()}` };
  }

  public async uploadMedia(): Promise<UploadedMedia> {
    return { mediaId: 'fake-media-id' };
  }

  public async getMedia(): Promise<MediaFile> {
    return { data: Buffer.from(''), mimeType: 'image/jpeg' };
  }

  public async createTemplate(): Promise<CreatedTemplateResult> {
    return { id: 'fake-template-id' };
  }

  public async getTemplate(): Promise<RemoteTemplate> {
    return { id: 'fake-template-id', name: 'unused', language: 'en_US', components: [] };
  }

  public async deleteTemplate(
    _wabaId: string,
    _accessToken: string,
    _payload: DeleteTemplatePayload,
  ): Promise<void> {
    // no-op
  }
}
