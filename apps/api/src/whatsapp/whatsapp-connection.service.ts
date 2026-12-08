import { randomInt, randomUUID } from 'node:crypto';
import { ConflictException, Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Prisma, type WhatsAppConnection } from '@cloudvision/database';
import {
  createCredentialEncryptionProvider,
  maskToken,
  type CredentialEncryptionProvider,
  type EmbeddedSignupAvailability,
  type EmbeddedSignupCallbackInput,
  type EncryptedPayload,
  type HostedEmbeddedSignupCallbackInput,
  type ManualWhatsAppSetupInput,
  type WhatsAppConnectionSummary,
} from '@cloudvision/shared';
import { PrismaService } from '../prisma/prisma.service';
import { loadEnv } from '../env';
import {
  META_GRAPH_CLIENT,
  MetaApiError,
  type MetaGraphClient,
  type PhoneNumberDetails,
} from './meta-graph-client';

/**
 * Meta's own documented "extras" payload shape for the v4 Embedded Signup
 * flow (both the JS-SDK and Meta-hosted-link variants) — a fixed protocol
 * constant, not a per-tenant or secret value, so it lives in code rather
 * than an env var. Only `appId`/`configId` (Meta's public, non-secret
 * identifiers) come from configuration, per the requirement that no Meta
 * identifier be hardcoded in source.
 */
function buildHostedOnboardingUrl(appId: string, configId: string): string {
  const extras = encodeURIComponent(
    JSON.stringify({
      version: 'v4',
      sessionInfoVersion: '3',
      featureType: 'whatsapp_business_app_onboarding',
    }),
  );
  return `https://business.facebook.com/messaging/whatsapp/onboard/?app_id=${encodeURIComponent(appId)}&config_id=${encodeURIComponent(configId)}&extras=${extras}`;
}

/**
 * Meta does not expose a stable, typed error code for "this phone number is
 * already registered" / "this app is already subscribed to this WABA" in
 * this codebase's Graph API surface — both are recognized defensively by
 * matching the (English) error message Meta returns for a repeat call.
 * Treating them as success (rather than a hard failure) is what makes
 * retrying the automated Hosted Embedded Signup completion safe: a second
 * attempt against an already-registered number or already-subscribed WABA
 * continues through the remaining steps instead of failing outright.
 */
const ALREADY_REGISTERED_PATTERN = /already\s*(?:registered|verified|active)/i;
const ALREADY_SUBSCRIBED_PATTERN = /already\s*subscribed/i;

function isAlreadyRegisteredError(error: unknown): boolean {
  return error instanceof MetaApiError && ALREADY_REGISTERED_PATTERN.test(error.message);
}

function isAlreadySubscribedError(error: unknown): boolean {
  return error instanceof MetaApiError && ALREADY_SUBSCRIBED_PATTERN.test(error.message);
}

/** Cryptographically secure 6-digit PIN (`crypto.randomInt`, never `Math.random`), zero-padded. */
function generateRegistrationPin(): string {
  return randomInt(0, 1_000_000).toString().padStart(6, '0');
}

type EncryptionMetadataJson = Omit<EncryptedPayload, 'ciphertext'>;

function toMetadata(payload: EncryptedPayload): EncryptionMetadataJson {
  return {
    algorithm: payload.algorithm,
    iv: payload.iv,
    authTag: payload.authTag,
    keyVersion: payload.keyVersion,
    schemaVersion: payload.schemaVersion,
  };
}

export interface SaveManualConnectionParams {
  organizationId: string;
  companyId: string;
  createdByUserId: string;
  input: ManualWhatsAppSetupInput;
}

export interface VerifyCredentialsResult {
  verified: boolean;
  details?: PhoneNumberDetails;
  error?: string;
}

export interface CompleteEmbeddedSignupParams {
  organizationId: string;
  companyId: string;
  createdByUserId: string;
  input: EmbeddedSignupCallbackInput;
}

export interface CompleteHostedEmbeddedSignupParams {
  organizationId: string;
  companyId: string;
  createdByUserId: string;
  input: HostedEmbeddedSignupCallbackInput;
}

@Injectable()
export class WhatsAppConnectionService {
  private readonly logger = new Logger(WhatsAppConnectionService.name);
  private readonly encryptionProvider: CredentialEncryptionProvider;

  public constructor(
    private readonly prisma: PrismaService,
    @Inject(META_GRAPH_CLIENT) private readonly metaClient: MetaGraphClient,
  ) {
    const env = loadEnv();
    this.encryptionProvider = createCredentialEncryptionProvider({
      provider: env.CREDENTIAL_ENCRYPTION_PROVIDER,
      encryptionKey: env.CREDENTIAL_ENCRYPTION_KEY,
      nodeEnv: env.NODE_ENV,
    });
  }

  public async getConnectionSummary(
    organizationId: string,
    companyId: string,
  ): Promise<WhatsAppConnectionSummary | null> {
    const connection = await this.prisma.whatsAppConnection.findUnique({
      where: { organizationId_companyId: { organizationId, companyId } },
    });
    return connection ? this.toSummary(connection) : null;
  }

  public getEmbeddedSignupAvailability(): EmbeddedSignupAvailability {
    const env = loadEnv();
    // Only appId/configId are strictly required to build the Meta-hosted
    // onboarding link — that flow needs no per-customer OAuth code, so no
    // app secret. META_APP_SECRET is still required for the JS-SDK code
    // hedge/fallback path (see completeHostedEmbeddedSignup), enforced
    // there with its own clear error rather than hiding the button here.
    if (!env.META_APP_ID || !env.META_CONFIG_ID) {
      return {
        available: false,
        message: 'Not configured yet. Set META_APP_ID and META_CONFIG_ID to enable Connect with Meta.',
      };
    }
    // appId/configId are Meta's own public identifiers required by the
    // Facebook JS SDK in the browser — never the app secret.
    return {
      available: true,
      appId: env.META_APP_ID,
      configId: env.META_CONFIG_ID,
      graphApiVersion: env.META_GRAPH_API_VERSION,
      hostedOnboardingUrl: buildHostedOnboardingUrl(env.META_APP_ID, env.META_CONFIG_ID),
    };
  }

  public async verifyManualCredentials(
    input: ManualWhatsAppSetupInput,
  ): Promise<VerifyCredentialsResult> {
    try {
      const details = await this.metaClient.getPhoneNumberDetails(
        input.phoneNumberId,
        input.accessToken,
      );
      return { verified: true, details };
    } catch (error) {
      const message =
        error instanceof MetaApiError
          ? error.message
          : 'Unable to reach Meta to verify these credentials.';
      return { verified: false, error: message };
    }
  }

  /**
   * Proves, against Meta, that the caller actually controls the WABA and
   * phone number they are claiming — before anything is persisted.
   *
   * This is the fix for the audit's cross-tenant connection-hijack finding.
   * `WhatsAppConnection.phoneNumberId` is globally unique and is the key
   * inbound webhooks are routed by (see WebhooksService), so a workspace
   * that could store an unverified, arbitrary phone_number_id would receive
   * another tenant's inbound WhatsApp messages in its own Inbox. A
   * `verifyManualCredentials` endpoint already existed, but it was a
   * *separate* call the client was merely expected to make first — ordering
   * a browser controls is not an authorization check.
   *
   * Two independent Graph calls, because neither alone is sufficient:
   *   - listPhoneNumbers(wabaId)  proves the token can act on that WABA and
   *     returns the numbers that genuinely belong to it. This is what
   *     rejects a phone number borrowed from someone else's WABA.
   *   - getPhoneNumberDetails(id) proves the token can act on that specific
   *     number, and yields the display name/quality rating worth storing.
   *
   * Never logs or returns the access token; Meta's own error text is
   * surfaced (it describes the permission problem, not the credential).
   */
  private async verifyManualOwnership(
    input: ManualWhatsAppSetupInput,
  ): Promise<PhoneNumberDetails> {
    let wabaNumbers: PhoneNumberDetails[];
    try {
      wabaNumbers = await this.metaClient.listPhoneNumbers(input.wabaId, input.accessToken);
    } catch (error) {
      const message =
        error instanceof MetaApiError
          ? error.message
          : 'Unable to reach Meta to verify this WhatsApp Business Account.';
      // Only non-secret identifiers — never the token.
      this.logger.warn(`Manual setup rejected: WABA ${input.wabaId} not accessible — ${message}`);
      throw new ConflictException(
        `These credentials cannot access WhatsApp Business Account ${input.wabaId}: ${message}`,
      );
    }

    if (!wabaNumbers.some((candidate) => candidate.id === input.phoneNumberId)) {
      this.logger.warn(
        `Manual setup rejected: phoneNumberId ${input.phoneNumberId} does not belong to WABA ${input.wabaId}.`,
      );
      throw new ConflictException(
        'This phone number does not belong to the specified WhatsApp Business Account.',
      );
    }

    try {
      return await this.metaClient.getPhoneNumberDetails(input.phoneNumberId, input.accessToken);
    } catch (error) {
      const message =
        error instanceof MetaApiError
          ? error.message
          : 'Unable to reach Meta to verify this phone number.';
      this.logger.warn(
        `Manual setup rejected: phoneNumberId ${input.phoneNumberId} not verifiable — ${message}`,
      );
      throw new ConflictException(`These credentials cannot access this phone number: ${message}`);
    }
  }

  public async saveManualConnection(
    params: SaveManualConnectionParams,
  ): Promise<WhatsAppConnectionSummary> {
    const { organizationId, companyId, createdByUserId, input } = params;

    // Verify ownership with Meta BEFORE any database write, so a rejected
    // claim can never disturb an existing, working connection row.
    const verified = await this.verifyManualOwnership(input);

    const existing = await this.prisma.whatsAppConnection.findUnique({
      where: { organizationId_companyId: { organizationId, companyId } },
    });

    const connectionId = existing?.id ?? randomUUID();

    const accessTokenPayload = await this.encryptionProvider.encrypt(input.accessToken, {
      companyId,
      connectionId,
      purpose: 'whatsapp_access_token',
    });
    const verifyTokenPayload = await this.encryptionProvider.encrypt(input.webhookVerifyToken, {
      companyId,
      connectionId,
      purpose: 'whatsapp_webhook_verify_token',
    });

    const data = {
      connectionMethod: 'MANUAL' as const,
      // Left as VERIFYING deliberately: ownership is now proven, but the
      // existing "Check connection" action is still what promotes a manual
      // connection to CONNECTED. Changing that state machine is beyond this
      // security fix.
      status: 'VERIFYING' as const,
      wabaId: input.wabaId,
      phoneNumberId: input.phoneNumberId,
      // Populated from the verification call above rather than left null —
      // previously a manual connection stored no display metadata at all.
      displayPhoneNumber: verified.displayPhoneNumber ?? existing?.displayPhoneNumber ?? null,
      verifiedDisplayName: verified.verifiedName ?? existing?.verifiedDisplayName ?? null,
      qualityRating: verified.qualityRating ?? existing?.qualityRating ?? null,
      encryptedAccessToken: accessTokenPayload.ciphertext,
      accessTokenEncryptionMetadata: toMetadata(accessTokenPayload),
      accessTokenMaskedHint: maskToken(input.accessToken),
      webhookVerifyTokenEncrypted: verifyTokenPayload.ciphertext,
      webhookVerifyTokenEncryptionMetadata: toMetadata(verifyTokenPayload),
      lastMetaApiSuccessAt: new Date(),
      createdByUserId,
    };

    try {
      const connection = existing
        ? await this.prisma.whatsAppConnection.update({ where: { id: existing.id }, data })
        : await this.prisma.whatsAppConnection.create({
            data: { id: connectionId, organizationId, companyId, ...data },
          });

      return this.toSummary(connection);
    } catch (error) {
      // WhatsAppConnection.phoneNumberId is globally unique. Before this,
      // a number already claimed by another workspace surfaced as an
      // unhandled P2002 — an opaque HTTP 500. Ownership verification above
      // makes this rare (the rightful owner is the only caller who can get
      // this far), but a genuine race between two workspaces legitimately
      // migrating the same number must still fail cleanly.
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new ConflictException(
          'This WhatsApp phone number is already connected to another workspace.',
        );
      }
      throw error;
    }
  }

  /**
   * Completes Facebook Login for Business / WhatsApp Embedded Signup.
   * Exchanges the one-time code server-side, then independently confirms
   * with Meta (using the freshly exchanged token, not just the browser's
   * say-so) that the claimed phone number is really reachable before
   * anything is persisted — the browser-supplied wabaId/phoneNumberId are
   * never trusted on their own. Shares the exact same
   * WhatsAppConnection row/uniqueness/encryption path as manual setup.
   */
  public async completeEmbeddedSignup(
    params: CompleteEmbeddedSignupParams,
  ): Promise<WhatsAppConnectionSummary> {
    const { organizationId, companyId, createdByUserId, input } = params;

    const env = loadEnv();
    if (!env.META_APP_ID || !env.META_APP_SECRET || !env.META_CONFIG_ID) {
      throw new ConflictException('Embedded Signup is not configured on this server.');
    }

    const { accessToken } = await this.metaClient.exchangeCodeForToken(input.code);

    let details: PhoneNumberDetails;
    try {
      details = await this.metaClient.getPhoneNumberDetails(input.phoneNumberId, accessToken);
    } catch (error) {
      const message =
        error instanceof MetaApiError
          ? error.message
          : 'Unable to confirm this phone number with Meta.';
      throw new ConflictException(message);
    }

    const existing = await this.prisma.whatsAppConnection.findUnique({
      where: { organizationId_companyId: { organizationId, companyId } },
    });

    const connectionId = existing?.id ?? randomUUID();

    const accessTokenPayload = await this.encryptionProvider.encrypt(accessToken, {
      companyId,
      connectionId,
      purpose: 'whatsapp_access_token',
    });

    const data = {
      connectionMethod: 'EMBEDDED_SIGNUP' as const,
      status: 'CONNECTED' as const,
      metaBusinessId: input.businessId ?? existing?.metaBusinessId ?? null,
      wabaId: input.wabaId,
      phoneNumberId: input.phoneNumberId,
      displayPhoneNumber: details.displayPhoneNumber ?? existing?.displayPhoneNumber ?? null,
      verifiedDisplayName: details.verifiedName ?? existing?.verifiedDisplayName ?? null,
      qualityRating: details.qualityRating ?? existing?.qualityRating ?? null,
      encryptedAccessToken: accessTokenPayload.ciphertext,
      accessTokenEncryptionMetadata: toMetadata(accessTokenPayload),
      accessTokenMaskedHint: maskToken(accessToken),
      // Embedded Signup has no per-connection webhook verify token — Meta
      // calls the platform-level webhook URL configured in the Meta App
      // dashboard, verified with an app-level secret (a later-milestone
      // concern), not a per-tenant one. Clear any leftover value from a
      // prior manual setup on this same company row.
      webhookVerifyTokenEncrypted: null,
      webhookVerifyTokenEncryptionMetadata: Prisma.DbNull,
      lastMetaApiSuccessAt: new Date(),
      createdByUserId,
    };

    const connection = existing
      ? await this.prisma.whatsAppConnection.update({ where: { id: existing.id }, data })
      : await this.prisma.whatsAppConnection.create({
          data: { id: connectionId, organizationId, companyId, ...data },
        });

    return this.toSummary(connection);
  }

  /**
   * Completes the Meta-hosted, zero-JS Embedded Signup link
   * (business.facebook.com/messaging/whatsapp/onboard) end to end,
   * automating every remaining step that previously had to be done by hand
   * against the Graph API: registering the phone number (with a
   * platform-generated two-step-verification PIN), subscribing this app to
   * the WABA's webhooks, and re-verifying the number before the connection
   * is ever marked CONNECTED. Two token-acquisition paths are supported
   * defensively:
   *   1. If the popup's postMessage happens to include `code` (observed to
   *      vary across Meta's rollouts), it is exchanged exactly like the
   *      JS-SDK flow — no separate secret needed.
   *   2. Otherwise, the platform's own long-lived system-user access token
   *      (META_SYSTEM_USER_ACCESS_TOKEN) is used. This works only once Meta
   *      has actually granted this platform partner access to the
   *      customer's WABA, which `listPhoneNumbers` below doubles as a live
   *      confirmation of — a client-supplied wabaId is never trusted on its
   *      own.
   * Every Graph API call — and the customer-facing token/PIN this method
   * generates — happens before any database write, so a failure at any
   * step never touches an existing manual or prior Embedded Signup
   * connection row, and a connection is only ever marked CONNECTED once
   * registration, subscription, and verification have all genuinely
   * succeeded. No secret this method handles (access token, PIN) is ever
   * returned in the response — see toSummary.
   */
  public async completeHostedEmbeddedSignup(
    params: CompleteHostedEmbeddedSignupParams,
  ): Promise<WhatsAppConnectionSummary> {
    const { organizationId, companyId, createdByUserId, input } = params;
    const env = loadEnv();

    // Non-secret identifiers only — never the code, the access token, the
    // PIN, or any derived credential. This is the one place that proves a
    // request actually reached the backend at all.
    this.logger.log(
      `Hosted Embedded Signup completion requested: organizationId=${organizationId} companyId=${companyId} ` +
        `wabaId=${input.wabaId} hasCode=${Boolean(input.code)} hasPhoneNumberId=${Boolean(input.phoneNumberId)}`,
    );

    let accessToken: string;
    if (input.code) {
      if (!env.META_APP_ID || !env.META_APP_SECRET) {
        this.logger.warn(`Hosted Embedded Signup rejected for companyId=${companyId}: Embedded Signup not configured.`);
        throw new ConflictException('Embedded Signup is not configured on this server.');
      }
      ({ accessToken } = await this.metaClient.exchangeCodeForToken(input.code));
    } else {
      if (!env.META_SYSTEM_USER_ACCESS_TOKEN) {
        this.logger.warn(
          `Hosted Embedded Signup rejected for companyId=${companyId}: no META_SYSTEM_USER_ACCESS_TOKEN configured.`,
        );
        throw new ConflictException(
          'Hosted Embedded Signup requires a Meta system-user access token configured on ' +
            'this server (META_SYSTEM_USER_ACCESS_TOKEN). Contact your platform administrator.',
        );
      }
      accessToken = env.META_SYSTEM_USER_ACCESS_TOKEN;
    }

    let phoneNumbers: PhoneNumberDetails[];
    try {
      phoneNumbers = await this.metaClient.listPhoneNumbers(input.wabaId, accessToken);
    } catch (error) {
      const message =
        error instanceof MetaApiError
          ? error.message
          : 'Meta has not yet confirmed this WhatsApp Business Account is accessible to this ' +
            'platform. This can take a minute to propagate after onboarding — please try again shortly.';
      this.logger.warn(`Hosted Embedded Signup listPhoneNumbers failed for wabaId=${input.wabaId}: ${message}`);
      throw new ConflictException(message);
    }
    if (phoneNumbers.length === 0) {
      this.logger.warn(`Hosted Embedded Signup: wabaId=${input.wabaId} has no phone numbers yet.`);
      throw new ConflictException('This WhatsApp Business Account has no phone numbers yet.');
    }

    let selected: PhoneNumberDetails;
    if (input.phoneNumberId) {
      const match = phoneNumbers.find((candidate) => candidate.id === input.phoneNumberId);
      if (!match) {
        this.logger.warn(
          `Hosted Embedded Signup: reported phoneNumberId=${input.phoneNumberId} not found under wabaId=${input.wabaId}.`,
        );
        throw new ConflictException(
          'The reported phone number does not belong to this WhatsApp Business Account.',
        );
      }
      selected = match;
    } else if (phoneNumbers.length === 1) {
      selected = phoneNumbers[0]!;
    } else {
      this.logger.warn(`Hosted Embedded Signup: wabaId=${input.wabaId} has ${phoneNumbers.length} phone numbers and none was specified.`);
      throw new ConflictException(
        'This WhatsApp Business Account has more than one phone number — contact support to finish setup.',
      );
    }

    const existing = await this.prisma.whatsAppConnection.findUnique({
      where: { organizationId_companyId: { organizationId, companyId } },
    });
    const connectionId = existing?.id ?? randomUUID();

    // Reuse the previously-generated PIN on a retry against the same phone
    // number (so a repeat /register call is genuinely idempotent instead of
    // rotating the two-step-verification PIN every attempt); generate a
    // fresh one otherwise. Never derived from the client, never logged.
    const existingRegistration =
      existing &&
      existing.phoneNumberId === selected.id &&
      existing.encryptedRegistrationPin &&
      existing.registrationPinEncryptionMetadata
        ? existing
        : null;
    const pin = existingRegistration
      ? await this.decryptRegistrationPin(existingRegistration)
      : generateRegistrationPin();

    this.logger.log(`Hosted Embedded Signup: registering phoneNumberId=${selected.id} for wabaId=${input.wabaId}.`);
    try {
      await this.metaClient.registerPhoneNumber(selected.id, accessToken, pin);
    } catch (error) {
      if (isAlreadyRegisteredError(error)) {
        this.logger.log(`Hosted Embedded Signup: phoneNumberId=${selected.id} was already registered — continuing.`);
      } else {
        const message =
          error instanceof MetaApiError ? error.message : 'Unable to register this phone number with Meta.';
        this.logger.warn(`Hosted Embedded Signup registerPhoneNumber failed for phoneNumberId=${selected.id}: ${message}`);
        throw new ConflictException(message);
      }
    }

    this.logger.log(`Hosted Embedded Signup: subscribing webhooks for wabaId=${input.wabaId}.`);
    try {
      await this.metaClient.subscribeAppToWaba(input.wabaId, accessToken);
    } catch (error) {
      if (isAlreadySubscribedError(error)) {
        this.logger.log(`Hosted Embedded Signup: wabaId=${input.wabaId} was already subscribed — continuing.`);
      } else {
        const message =
          error instanceof MetaApiError
            ? error.message
            : 'Unable to subscribe this platform to WhatsApp webhook events for this account.';
        this.logger.warn(`Hosted Embedded Signup subscribeAppToWaba failed for wabaId=${input.wabaId}: ${message}`);
        throw new ConflictException(message);
      }
    }

    this.logger.log(`Hosted Embedded Signup: verifying phoneNumberId=${selected.id}.`);
    let verified: PhoneNumberDetails;
    try {
      verified = await this.metaClient.getPhoneNumberDetails(selected.id, accessToken);
    } catch (error) {
      const message =
        error instanceof MetaApiError
          ? error.message
          : 'Registered with Meta, but could not verify the phone number afterward. Please try again.';
      this.logger.warn(`Hosted Embedded Signup verification failed for phoneNumberId=${selected.id}: ${message}`);
      throw new ConflictException(message);
    }

    const accessTokenPayload = await this.encryptionProvider.encrypt(accessToken, {
      companyId,
      connectionId,
      purpose: 'whatsapp_access_token',
    });
    const pinPayload = await this.encryptionProvider.encrypt(pin, {
      companyId,
      connectionId,
      purpose: 'whatsapp_registration_pin',
    });

    const data = {
      connectionMethod: 'EMBEDDED_SIGNUP' as const,
      status: 'CONNECTED' as const,
      metaBusinessId: input.businessId ?? existing?.metaBusinessId ?? null,
      wabaId: input.wabaId,
      phoneNumberId: selected.id,
      displayPhoneNumber:
        verified.displayPhoneNumber ?? selected.displayPhoneNumber ?? existing?.displayPhoneNumber ?? null,
      verifiedDisplayName: verified.verifiedName ?? selected.verifiedName ?? existing?.verifiedDisplayName ?? null,
      qualityRating: verified.qualityRating ?? selected.qualityRating ?? existing?.qualityRating ?? null,
      encryptedAccessToken: accessTokenPayload.ciphertext,
      accessTokenEncryptionMetadata: toMetadata(accessTokenPayload),
      accessTokenMaskedHint: maskToken(accessToken),
      encryptedRegistrationPin: pinPayload.ciphertext,
      registrationPinEncryptionMetadata: toMetadata(pinPayload),
      webhookVerifyTokenEncrypted: null,
      webhookVerifyTokenEncryptionMetadata: Prisma.DbNull,
      webhookSubscriptionStatus: 'ACTIVE' as const,
      lastMetaApiSuccessAt: new Date(),
      createdByUserId,
    };

    const connection = existing
      ? await this.prisma.whatsAppConnection.update({ where: { id: existing.id }, data })
      : await this.prisma.whatsAppConnection.create({
          data: { id: connectionId, organizationId, companyId, ...data },
        });

    this.logger.log(
      `Hosted Embedded Signup completed: companyId=${companyId} connectionId=${connection.id} phoneNumberId=${selected.id}`,
    );

    return this.toSummary(connection);
  }

  public async checkConnection(
    organizationId: string,
    companyId: string,
  ): Promise<WhatsAppConnectionSummary> {
    const connection = await this.requireConnection(organizationId, companyId);

    if (
      !connection.encryptedAccessToken ||
      !connection.accessTokenEncryptionMetadata ||
      !connection.phoneNumberId
    ) {
      throw new ConflictException('This connection has no stored credentials to check yet.');
    }

    const accessToken = await this.decryptAccessToken(connection);

    try {
      const details = await this.metaClient.getPhoneNumberDetails(
        connection.phoneNumberId,
        accessToken,
      );
      const updated = await this.prisma.whatsAppConnection.update({
        where: { id: connection.id },
        data: {
          status: 'CONNECTED',
          displayPhoneNumber: details.displayPhoneNumber ?? connection.displayPhoneNumber,
          verifiedDisplayName: details.verifiedName ?? connection.verifiedDisplayName,
          qualityRating: details.qualityRating ?? connection.qualityRating,
          lastMetaApiSuccessAt: new Date(),
        },
      });
      return this.toSummary(updated);
    } catch {
      const updated = await this.prisma.whatsAppConnection.update({
        where: { id: connection.id },
        data: { status: 'ERROR' },
      });
      return this.toSummary(updated);
    }
  }

  public async prepareReconnect(
    organizationId: string,
    companyId: string,
  ): Promise<WhatsAppConnectionSummary> {
    const connection = await this.requireConnection(organizationId, companyId);
    const updated = await this.prisma.whatsAppConnection.update({
      where: { id: connection.id },
      data: { status: 'VERIFYING', lastMetaApiSuccessAt: null },
    });
    return this.toSummary(updated);
  }

  /**
   * Shared by every module that needs to actually talk to Meta on a
   * tenant's behalf (template sync/send, inbox reply/new-message) — one
   * place that enforces "a connection with real, decryptable credentials
   * exists" instead of each caller re-deriving that check. This already
   * satisfies rule 13 of the Milestone 2 spec ("sending APIs must reject
   * requests safely" until WhatsApp is connected) for the common case (no
   * connection configured at all); a connection that exists but is not yet
   * CONNECTED (e.g. a freshly-saved manual setup still VERIFYING) is
   * deliberately still allowed through here — Meta's own response is the
   * source of truth for whether it can actually send, exactly as before
   * this milestone (see rule 14: preserve existing messaging/templates
   * functionality).
   */
  public async getConnectionWithDecryptedToken(
    organizationId: string,
    companyId: string,
  ): Promise<{ connection: WhatsAppConnection; accessToken: string }> {
    const connection = await this.requireConnection(organizationId, companyId);
    if (!connection.encryptedAccessToken || !connection.accessTokenEncryptionMetadata) {
      throw new ConflictException('This company has no stored WhatsApp credentials yet.');
    }
    const accessToken = await this.decryptAccessToken(connection);
    return { connection, accessToken };
  }

  private async requireConnection(
    organizationId: string,
    companyId: string,
  ): Promise<WhatsAppConnection> {
    const connection = await this.prisma.whatsAppConnection.findUnique({
      where: { organizationId_companyId: { organizationId, companyId } },
    });
    if (!connection) {
      throw new NotFoundException('No WhatsApp connection configured for this company.');
    }
    return connection;
  }

  private async decryptAccessToken(connection: WhatsAppConnection): Promise<string> {
    const metadata = connection.accessTokenEncryptionMetadata as unknown as EncryptionMetadataJson;
    return this.encryptionProvider.decrypt(
      { ciphertext: connection.encryptedAccessToken ?? '', ...metadata },
      {
        companyId: connection.companyId,
        connectionId: connection.id,
        purpose: 'whatsapp_access_token',
      },
    );
  }

  /** Only ever called to resubmit the same PIN on a Hosted Embedded Signup retry — see completeHostedEmbeddedSignup. */
  private async decryptRegistrationPin(connection: WhatsAppConnection): Promise<string> {
    const metadata = connection.registrationPinEncryptionMetadata as unknown as EncryptionMetadataJson;
    return this.encryptionProvider.decrypt(
      { ciphertext: connection.encryptedRegistrationPin ?? '', ...metadata },
      {
        companyId: connection.companyId,
        connectionId: connection.id,
        purpose: 'whatsapp_registration_pin',
      },
    );
  }

  private toSummary(connection: WhatsAppConnection): WhatsAppConnectionSummary {
    return {
      id: connection.id,
      connectionMethod: connection.connectionMethod,
      status: connection.status,
      metaBusinessId: connection.metaBusinessId,
      wabaId: connection.wabaId,
      phoneNumberId: connection.phoneNumberId,
      displayPhoneNumber: connection.displayPhoneNumber,
      verifiedDisplayName: connection.verifiedDisplayName,
      qualityRating: connection.qualityRating,
      hasAccessToken: Boolean(connection.encryptedAccessToken),
      maskedAccessTokenHint: connection.accessTokenMaskedHint,
      tokenExpiresAt: connection.tokenExpiresAt?.toISOString() ?? null,
      webhookSubscriptionStatus: connection.webhookSubscriptionStatus,
      lastMetaApiSuccessAt: connection.lastMetaApiSuccessAt?.toISOString() ?? null,
      lastWebhookAt: connection.lastWebhookAt?.toISOString() ?? null,
      createdAt: connection.createdAt.toISOString(),
      updatedAt: connection.updatedAt.toISOString(),
    };
  }
}
