// Configure Meta as "available" for every test in this file — the
// not-configured case is already covered by whatsapp-connection.test.ts,
// which never sets these.
process.env.META_APP_ID = 'test-meta-app-id';
process.env.META_APP_SECRET = 'test-meta-app-secret-value';
process.env.META_CONFIG_ID = 'test-meta-config-id';
process.env.META_GRAPH_API_VERSION = 'v21.0';

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { INestApplication } from '@nestjs/common';
import type {
  CreatedTemplateResult,
  ExchangedToken,
  MediaFile,
  MetaGraphClient,
  PhoneNumberDetails,
  RemoteTemplate,
  SendMessageResult,
  TemplateMessagePayload,
  UploadedMedia,
} from '../src/whatsapp/meta-graph-client';
import {
  createTestApp,
  getPrisma,
  loginAndGetCookie,
  seedOrgWithUser,
  selectWorkspace,
  type SeededMember,
} from './helpers';

/** Never calls graph.facebook.com — records what it was asked for instead. */
class FakeMetaGraphClient implements MetaGraphClient {
  public exchangedCodes: string[] = [];
  public phoneLookups: Array<{ phoneNumberId: string; accessToken: string }> = [];

  public tokenResult: ExchangedToken = { accessToken: 'FAKE-LONG-LIVED-TOKEN-VALUE' };
  public phoneDetails: PhoneNumberDetails = {
    id: 'unset',
    displayPhoneNumber: '+1 555-0100',
    verifiedName: 'Acme Test Business',
    qualityRating: 'GREEN',
  };
  public phoneLookupShouldFail = false;

  // --- Meta-hosted (zero-code) flow state ---
  public wabaPhoneNumbers: Record<string, PhoneNumberDetails[]> = {};
  public wabaAccessCalls: Array<{ wabaId: string; accessToken: string }> = [];
  public subscribeCalls: Array<{ wabaId: string; accessToken: string }> = [];
  public wabaAccessShouldFail = false;
  public subscribeShouldFail = false;

  public async exchangeCodeForToken(code: string): Promise<ExchangedToken> {
    this.exchangedCodes.push(code);
    return this.tokenResult;
  }

  public async getPhoneNumberDetails(
    phoneNumberId: string,
    accessToken: string,
  ): Promise<PhoneNumberDetails> {
    this.phoneLookups.push({ phoneNumberId, accessToken });
    if (this.phoneLookupShouldFail) {
      throw new Error('Meta rejected this phone number for this token.');
    }
    return { ...this.phoneDetails, id: phoneNumberId };
  }

  public async getMedia(): Promise<MediaFile> {
    throw new Error('getMedia is not used by this test.');
  }

  public async uploadMedia(): Promise<UploadedMedia> {
    throw new Error('uploadMedia is not used by this test.');
  }

  public async sendImageMessage(): Promise<SendMessageResult> {
    throw new Error('sendImageMessage is not used by this test.');
  }

  public async sendAudioMessage(): Promise<SendMessageResult> {
    throw new Error('sendAudioMessage is not used by this test.');
  }

  public async listTemplates(): Promise<RemoteTemplate[]> {
    return [];
  }

  public async sendTemplateMessage(
    _phoneNumberId: string,
    _accessToken: string,
    _payload: TemplateMessagePayload,
  ): Promise<SendMessageResult> {
    return { metaMessageId: 'fake-message-id' };
  }

  public async sendTextMessage(): Promise<SendMessageResult> {
    return { metaMessageId: 'fake-message-id' };
  }

  public async listPhoneNumbers(wabaId: string, accessToken: string): Promise<PhoneNumberDetails[]> {
    this.wabaAccessCalls.push({ wabaId, accessToken });
    if (this.wabaAccessShouldFail) {
      throw new Error('Meta rejected this system-user token for this WABA (not yet a confirmed partner).');
    }
    return this.wabaPhoneNumbers[wabaId] ?? [];
  }

  public async subscribeAppToWaba(wabaId: string, accessToken: string): Promise<void> {
    this.subscribeCalls.push({ wabaId, accessToken });
    if (this.subscribeShouldFail) {
      throw new Error('Meta rejected the webhook subscription request.');
    }
  }

  public async registerPhoneNumber(): Promise<void> {
    // no-op — this file only exercises the JS-SDK code-exchange callback,
    // which never calls registerPhoneNumber (see
    // whatsapp-hosted-embedded-signup.test.ts for that coverage).
  }

  public async createTemplate(): Promise<CreatedTemplateResult> {
    return { id: 'unused' };
  }

  public async getTemplate(): Promise<RemoteTemplate> {
    return { id: 'unused', name: 'unused', language: 'unused', components: [] };
  }
}

/** Meta's phone_number_id is globally unique, so each call needs its own
 * value by default — every test creates a fresh company, and the schema
 * now enforces global uniqueness on WhatsAppConnection.phoneNumberId. */
function callbackPayload(overrides: Partial<Record<string, string>> = {}) {
  const uniqueDigits = randomUUID().replace(/\D/g, '').padEnd(15, '2').slice(0, 15);
  return {
    code: 'fake-auth-code-from-fb-login',
    wabaId: `111${uniqueDigits}`.slice(0, 15),
    phoneNumberId: uniqueDigits,
    businessId: '333000333000333',
    ...overrides,
  };
}

describe('WhatsApp Embedded Signup', () => {
  let app: INestApplication;
  let fakeMeta: FakeMetaGraphClient;

  beforeAll(async () => {
    fakeMeta = new FakeMetaGraphClient();
    app = await createTestApp({ metaClient: fakeMeta });
  });

  afterAll(async () => {
    await app.close();
  });

  async function authenticatedMember(
    role: Parameters<typeof seedOrgWithUser>[1],
  ): Promise<SeededMember & { cookie: string }> {
    const prisma = getPrisma(app);
    const member = await seedOrgWithUser(prisma, role);
    const cookie = await loginAndGetCookie(app, member.email);
    const selectRes = await selectWorkspace(app, cookie, member.organizationId, member.companyId);
    if (selectRes.status !== 200) {
      throw new Error(
        `Failed to select workspace: ${selectRes.status} ${JSON.stringify(selectRes.body)}`,
      );
    }
    return { ...member, cookie };
  }

  it('reports itself available with the public appId/configId when Meta env vars are configured', async () => {
    const member = await authenticatedMember('VIEWER');
    const res = await request(app.getHttpServer())
      .get('/whatsapp/connection/embedded-signup')
      .set('Cookie', member.cookie);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      available: true,
      appId: 'test-meta-app-id',
      configId: 'test-meta-config-id',
      graphApiVersion: 'v21.0',
      hostedOnboardingUrl:
        'https://business.facebook.com/messaging/whatsapp/onboard/?app_id=test-meta-app-id&config_id=test-meta-config-id' +
        '&extras=%7B%22version%22%3A%22v4%22%2C%22sessionInfoVersion%22%3A%223%22%2C%22featureType%22%3A%22whatsapp_business_app_onboarding%22%7D',
    });
    // The app secret must never appear in a response reachable by the browser.
    expect(JSON.stringify(res.body)).not.toContain('test-meta-app-secret-value');
  });

  it.each(['VIEWER', 'AGENT', 'MANAGER'] as const)(
    '%s cannot complete Embedded Signup, and Meta is never called',
    async (role) => {
      fakeMeta.exchangedCodes = [];
      const member = await authenticatedMember(role);

      const res = await request(app.getHttpServer())
        .post('/whatsapp/connection/embedded-signup/callback')
        .set('Cookie', member.cookie)
        .send(callbackPayload());

      expect(res.status).toBe(403);
      // The permission guard must run before any Meta call — a viewer's
      // request must never reach the code-exchange step.
      expect(fakeMeta.exchangedCodes).toHaveLength(0);
    },
  );

  it('COMPANY_ADMIN completes the flow: exchanges the code, confirms the phone number, and stores the connection', async () => {
    const admin = await authenticatedMember('COMPANY_ADMIN');
    const payload = callbackPayload();

    const res = await request(app.getHttpServer())
      .post('/whatsapp/connection/embedded-signup/callback')
      .set('Cookie', admin.cookie)
      .send(payload);

    expect(res.status).toBe(200);
    expect(fakeMeta.exchangedCodes).toContain(payload.code);
    expect(fakeMeta.phoneLookups.at(-1)).toEqual({
      phoneNumberId: payload.phoneNumberId,
      accessToken: fakeMeta.tokenResult.accessToken,
    });

    const connection = res.body.connection;
    expect(connection.connectionMethod).toBe('EMBEDDED_SIGNUP');
    expect(connection.status).toBe('CONNECTED');
    expect(connection.wabaId).toBe(payload.wabaId);
    expect(connection.phoneNumberId).toBe(payload.phoneNumberId);
    expect(connection.metaBusinessId).toBe(payload.businessId);
    expect(connection.displayPhoneNumber).toBe(fakeMeta.phoneDetails.displayPhoneNumber);
    expect(connection.verifiedDisplayName).toBe(fakeMeta.phoneDetails.verifiedName);
    expect(connection.qualityRating).toBe(fakeMeta.phoneDetails.qualityRating);
    expect(connection.hasAccessToken).toBe(true);
    expect(
      connection.maskedAccessTokenHint.endsWith(fakeMeta.tokenResult.accessToken.slice(-4)),
    ).toBe(true);

    // Never returned to the browser, under any field name.
    const serialized = JSON.stringify(res.body);
    expect(serialized).not.toContain(fakeMeta.tokenResult.accessToken);
    expect(connection.encryptedAccessToken).toBeUndefined();
    expect(connection.accessTokenEncryptionMetadata).toBeUndefined();
  });

  it('encrypts the exchanged token before persisting it — the plaintext never appears in the database row', async () => {
    const admin = await authenticatedMember('COMPANY_ADMIN');
    const payload = callbackPayload();

    await request(app.getHttpServer())
      .post('/whatsapp/connection/embedded-signup/callback')
      .set('Cookie', admin.cookie)
      .send(payload);

    const prisma = getPrisma(app);
    const row = await prisma.whatsAppConnection.findUnique({
      where: {
        organizationId_companyId: {
          organizationId: admin.organizationId,
          companyId: admin.companyId,
        },
      },
    });

    expect(row).toBeTruthy();
    expect(row!.connectionMethod).toBe('EMBEDDED_SIGNUP');
    expect(row!.encryptedAccessToken).toBeTruthy();
    expect(row!.encryptedAccessToken).not.toContain(fakeMeta.tokenResult.accessToken);
    expect(JSON.stringify(row)).not.toContain(fakeMeta.tokenResult.accessToken);
    // Embedded Signup has no per-connection webhook verify token.
    expect(row!.webhookVerifyTokenEncrypted).toBeNull();
  });

  it('fails closed when Meta rejects the claimed phone number for the exchanged token, and stores nothing', async () => {
    const admin = await authenticatedMember('COMPANY_ADMIN');
    fakeMeta.phoneLookupShouldFail = true;

    try {
      const res = await request(app.getHttpServer())
        .post('/whatsapp/connection/embedded-signup/callback')
        .set('Cookie', admin.cookie)
        .send(callbackPayload());

      expect(res.status).toBe(409);

      const prisma = getPrisma(app);
      const row = await prisma.whatsAppConnection.findUnique({
        where: {
          organizationId_companyId: {
            organizationId: admin.organizationId,
            companyId: admin.companyId,
          },
        },
      });
      expect(row).toBeNull();
    } finally {
      fakeMeta.phoneLookupShouldFail = false;
    }
  });

  it('reuses the same connection row when switching a company from manual setup to Embedded Signup (uniqueness by company preserved)', async () => {
    const admin = await authenticatedMember('COMPANY_ADMIN');

    await request(app.getHttpServer())
      .post('/whatsapp/connection/manual')
      .set('Cookie', admin.cookie)
      .send({
        phoneNumberId: 'manual-phone-id',
        wabaId: 'manual-waba-id',
        accessToken: 'a'.repeat(30),
        webhookVerifyToken: 'manual-verify-token',
      });

    const res = await request(app.getHttpServer())
      .post('/whatsapp/connection/embedded-signup/callback')
      .set('Cookie', admin.cookie)
      .send(callbackPayload());

    expect(res.status).toBe(200);
    expect(res.body.connection.connectionMethod).toBe('EMBEDDED_SIGNUP');

    const prisma = getPrisma(app);
    const rows = await prisma.whatsAppConnection.findMany({
      where: { organizationId: admin.organizationId, companyId: admin.companyId },
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.connectionMethod).toBe('EMBEDDED_SIGNUP');
    // The old manual webhook verify token must be cleared, not left behind.
    expect(rows[0]!.webhookVerifyTokenEncrypted).toBeNull();
  });

  it('rejects a malformed callback body', async () => {
    const admin = await authenticatedMember('COMPANY_ADMIN');
    const res = await request(app.getHttpServer())
      .post('/whatsapp/connection/embedded-signup/callback')
      .set('Cookie', admin.cookie)
      .send({ code: '' });
    expect(res.status).toBe(400);
  });

  describe('Meta-hosted Embedded Signup — blocked without a system-user token', () => {
    it('reports the hosted onboarding URL as available (no app secret required to build the link)', async () => {
      const member = await authenticatedMember('VIEWER');
      const res = await request(app.getHttpServer())
        .get('/whatsapp/connection/embedded-signup')
        .set('Cookie', member.cookie);
      expect(res.status).toBe(200);
      expect(res.body.available).toBe(true);
      expect(res.body.hostedOnboardingUrl).toContain('business.facebook.com/messaging/whatsapp/onboard');
      expect(res.body.hostedOnboardingUrl).toContain('app_id=test-meta-app-id');
      expect(res.body.hostedOnboardingUrl).toContain('config_id=test-meta-config-id');
    });

    it('fails closed with a clear, actionable error when no code is present and META_SYSTEM_USER_ACCESS_TOKEN is not configured', async () => {
      const admin = await authenticatedMember('COMPANY_ADMIN');

      const res = await request(app.getHttpServer())
        .post('/whatsapp/connection/embedded-signup/hosted-complete')
        .set('Cookie', admin.cookie)
        .send({ wabaId: randomUUID().replace(/\D/g, '').padEnd(15, '1').slice(0, 15) });

      expect(res.status).toBe(409);
      expect(res.body.message).toContain('META_SYSTEM_USER_ACCESS_TOKEN');

      const prisma = getPrisma(app);
      const row = await prisma.whatsAppConnection.findUnique({
        where: { organizationId_companyId: { organizationId: admin.organizationId, companyId: admin.companyId } },
      });
      expect(row).toBeNull();
    });
  });
});
