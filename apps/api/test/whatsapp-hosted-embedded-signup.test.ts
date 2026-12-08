// This file exercises the Meta-hosted, zero-JS-SDK Embedded Signup
// completion endpoint. It sets its own env vars at the top (before any
// imports run) because `loadEnv()` caches its result for this file's
// lifetime — see apps/api/src/env.ts. META_SYSTEM_USER_ACCESS_TOKEN is
// configured here specifically so the "happy path" and failure-mode tests
// can exercise the system-user-token branch; the "not configured" blocker
// case is covered separately in whatsapp-embedded-signup.test.ts, which
// never sets this variable.
process.env.META_APP_ID = 'test-meta-app-id';
process.env.META_APP_SECRET = 'test-meta-app-secret-value';
process.env.META_CONFIG_ID = 'test-meta-config-id';
process.env.META_GRAPH_API_VERSION = 'v21.0';
process.env.META_SYSTEM_USER_ACCESS_TOKEN = 'FAKE-SYSTEM-USER-TOKEN-VALUE';

import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { INestApplication } from '@nestjs/common';
import {
  MetaApiError,
  type CreatedTemplateResult,
  type ExchangedToken,
  type MediaFile,
  type MetaGraphClient,
  type PhoneNumberDetails,
  type RemoteTemplate,
  type SendMessageResult,
  type TemplateMessagePayload,
  type UploadedMedia,
} from '../src/whatsapp/meta-graph-client';
import {
  createTestApp,
  getPrisma,
  loginAndGetCookie,
  seedOrgWithUser,
  selectWorkspace,
  type SeededMember,
} from './helpers';

class FakeMetaGraphClient implements MetaGraphClient {
  public exchangedCodes: string[] = [];
  public tokenResult: ExchangedToken = { accessToken: 'FAKE-EXCHANGED-CODE-TOKEN' };

  public wabaPhoneNumbers: Record<string, PhoneNumberDetails[]> = {};
  public phoneNumberDetails: Record<string, PhoneNumberDetails> = {};
  public wabaAccessCalls: Array<{ wabaId: string; accessToken: string }> = [];
  public subscribeCalls: Array<{ wabaId: string; accessToken: string }> = [];
  public registerCalls: Array<{ phoneNumberId: string; accessToken: string; pin: string }> = [];
  public detailCalls: Array<{ phoneNumberId: string; accessToken: string }> = [];
  public wabaAccessShouldFail = false;
  public subscribeShouldFail = false;
  /**
   * false: succeeds normally.
   * 'error': a hard, non-idempotent failure — the service must fail closed.
   * 'already-registered': Meta's own "already registered" error (a real
   * MetaApiError, matching the pattern the service checks for) — the
   * service must treat this as success and continue.
   */
  public registerShouldFail: false | 'error' | 'already-registered' = false;
  public detailShouldFail = false;

  public async getPhoneNumberDetails(phoneNumberId: string, accessToken: string): Promise<PhoneNumberDetails> {
    this.detailCalls.push({ phoneNumberId, accessToken });
    if (this.detailShouldFail) {
      throw new Error('Meta could not confirm this phone number.');
    }
    return this.phoneNumberDetails[phoneNumberId] ?? { id: phoneNumberId };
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

  public async exchangeCodeForToken(code: string): Promise<ExchangedToken> {
    this.exchangedCodes.push(code);
    return this.tokenResult;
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

  public async registerPhoneNumber(phoneNumberId: string, accessToken: string, pin: string): Promise<void> {
    this.registerCalls.push({ phoneNumberId, accessToken, pin });
    if (this.registerShouldFail === 'error') {
      throw new Error('Meta rejected phone number registration.');
    }
    if (this.registerShouldFail === 'already-registered') {
      throw new MetaApiError('(#100) This phone number is already registered.', 400);
    }
  }

  public async subscribeAppToWaba(wabaId: string, accessToken: string): Promise<void> {
    this.subscribeCalls.push({ wabaId, accessToken });
    if (this.subscribeShouldFail) {
      throw new Error('Meta rejected the webhook subscription request.');
    }
  }

  public async createTemplate(): Promise<CreatedTemplateResult> {
    return { id: 'unused' };
  }

  public async getTemplate(): Promise<RemoteTemplate> {
    return { id: 'unused', name: 'unused', language: 'unused', components: [] };
  }
}

function uniqueDigits(seed: string): string {
  return randomUUID().replace(/\D/g, '').padEnd(15, seed).slice(0, 15);
}

describe('Meta-hosted Embedded Signup (hosted-complete)', () => {
  let app: INestApplication;
  let fakeMeta: FakeMetaGraphClient;

  beforeAll(async () => {
    fakeMeta = new FakeMetaGraphClient();
    app = await createTestApp({ metaClient: fakeMeta });
  });

  afterAll(async () => {
    await app.close();
  });

  afterEach(() => {
    fakeMeta.exchangedCodes = [];
    fakeMeta.wabaPhoneNumbers = {};
    fakeMeta.phoneNumberDetails = {};
    fakeMeta.wabaAccessCalls = [];
    fakeMeta.subscribeCalls = [];
    fakeMeta.registerCalls = [];
    fakeMeta.detailCalls = [];
    fakeMeta.wabaAccessShouldFail = false;
    fakeMeta.subscribeShouldFail = false;
    fakeMeta.registerShouldFail = false;
    fakeMeta.detailShouldFail = false;
  });

  async function authenticatedMember(
    role: Parameters<typeof seedOrgWithUser>[1],
  ): Promise<SeededMember & { cookie: string }> {
    const prisma = getPrisma(app);
    const member = await seedOrgWithUser(prisma, role);
    const cookie = await loginAndGetCookie(app, member.email);
    const selectRes = await selectWorkspace(app, cookie, member.organizationId, member.companyId);
    if (selectRes.status !== 200) {
      throw new Error(`Failed to select workspace: ${selectRes.status} ${JSON.stringify(selectRes.body)}`);
    }
    return { ...member, cookie };
  }

  it('COMPANY_ADMIN completes the hosted flow with the platform system-user token: registers the phone number with a generated PIN, subscribes the webhook, verifies the connection, and stores everything encrypted', async () => {
    const admin = await authenticatedMember('COMPANY_ADMIN');
    const wabaId = uniqueDigits('1');
    const phoneNumberId = uniqueDigits('2');
    fakeMeta.wabaPhoneNumbers[wabaId] = [
      { id: phoneNumberId, displayPhoneNumber: '+1 555-0199', verifiedName: 'Acme Hosted Co', qualityRating: 'GREEN' },
    ];
    fakeMeta.phoneNumberDetails[phoneNumberId] = {
      id: phoneNumberId,
      displayPhoneNumber: '+1 555-0199',
      verifiedName: 'Acme Hosted Co',
      qualityRating: 'GREEN',
    };

    const res = await request(app.getHttpServer())
      .post('/whatsapp/connection/embedded-signup/hosted-complete')
      .set('Cookie', admin.cookie)
      .send({ wabaId, businessId: 'biz-123' });

    expect(res.status).toBe(200);
    const connection = res.body.connection;
    expect(connection.connectionMethod).toBe('EMBEDDED_SIGNUP');
    expect(connection.status).toBe('CONNECTED');
    expect(connection.wabaId).toBe(wabaId);
    expect(connection.phoneNumberId).toBe(phoneNumberId);
    expect(connection.displayPhoneNumber).toBe('+1 555-0199');
    expect(connection.webhookSubscriptionStatus).toBe('ACTIVE');
    expect(connection.hasAccessToken).toBe(true);

    // The system-user token — never the app secret or an app-issued code —
    // is what's used to talk to Meta on this WABA's behalf.
    expect(fakeMeta.wabaAccessCalls).toEqual([{ wabaId, accessToken: 'FAKE-SYSTEM-USER-TOKEN-VALUE' }]);
    expect(fakeMeta.exchangedCodes).toHaveLength(0);

    // The full automated sequence ran: register (with a real 6-digit PIN,
    // never the client's, never a fixed/guessable one) → subscribe → verify.
    expect(fakeMeta.registerCalls).toHaveLength(1);
    expect(fakeMeta.registerCalls[0]!.phoneNumberId).toBe(phoneNumberId);
    expect(fakeMeta.registerCalls[0]!.accessToken).toBe('FAKE-SYSTEM-USER-TOKEN-VALUE');
    expect(fakeMeta.registerCalls[0]!.pin).toMatch(/^\d{6}$/);
    expect(fakeMeta.subscribeCalls).toEqual([{ wabaId, accessToken: 'FAKE-SYSTEM-USER-TOKEN-VALUE' }]);
    expect(fakeMeta.detailCalls).toEqual([{ phoneNumberId, accessToken: 'FAKE-SYSTEM-USER-TOKEN-VALUE' }]);

    // Never returned to the browser, under any field name — including the PIN.
    const serialized = JSON.stringify(res.body);
    expect(serialized).not.toContain('FAKE-SYSTEM-USER-TOKEN-VALUE');
    expect(serialized).not.toContain(fakeMeta.registerCalls[0]!.pin);
    expect(connection.encryptedAccessToken).toBeUndefined();
    expect(connection.encryptedRegistrationPin).toBeUndefined();
    expect(connection.registrationPin).toBeUndefined();

    const prisma = getPrisma(app);
    const row = await prisma.whatsAppConnection.findUnique({
      where: { organizationId_companyId: { organizationId: admin.organizationId, companyId: admin.companyId } },
    });
    expect(row!.encryptedAccessToken).toBeTruthy();
    expect(row!.encryptedAccessToken).not.toContain('FAKE-SYSTEM-USER-TOKEN-VALUE');
    expect(row!.encryptedRegistrationPin).toBeTruthy();
    expect(row!.encryptedRegistrationPin).not.toContain(fakeMeta.registerCalls[0]!.pin);
    expect(JSON.stringify(row)).not.toContain('FAKE-SYSTEM-USER-TOKEN-VALUE');
    expect(JSON.stringify(row)).not.toContain(fakeMeta.registerCalls[0]!.pin);
  });

  it('an already-registered phone number is treated as an idempotent success — registration continues through subscribe/verify instead of failing', async () => {
    const admin = await authenticatedMember('COMPANY_ADMIN');
    const wabaId = uniqueDigits('a');
    const phoneNumberId = uniqueDigits('b');
    fakeMeta.wabaPhoneNumbers[wabaId] = [{ id: phoneNumberId, displayPhoneNumber: '+1 555-0111' }];
    fakeMeta.registerShouldFail = 'already-registered';

    const res = await request(app.getHttpServer())
      .post('/whatsapp/connection/embedded-signup/hosted-complete')
      .set('Cookie', admin.cookie)
      .send({ wabaId });

    expect(res.status).toBe(200);
    expect(res.body.connection.status).toBe('CONNECTED');
    expect(fakeMeta.registerCalls).toHaveLength(1);
    // Registration "failing" with already-registered must not block the
    // remaining steps.
    expect(fakeMeta.subscribeCalls).toHaveLength(1);
    expect(fakeMeta.detailCalls).toHaveLength(1);
  });

  it('registration failure (a genuine Meta rejection, not already-registered) fails closed: 409, no connection created, subscribe never attempted', async () => {
    const admin = await authenticatedMember('COMPANY_ADMIN');
    const wabaId = uniqueDigits('c');
    const phoneNumberId = uniqueDigits('d');
    fakeMeta.wabaPhoneNumbers[wabaId] = [{ id: phoneNumberId }];
    fakeMeta.registerShouldFail = 'error';

    const res = await request(app.getHttpServer())
      .post('/whatsapp/connection/embedded-signup/hosted-complete')
      .set('Cookie', admin.cookie)
      .send({ wabaId });

    expect(res.status).toBe(409);
    expect(fakeMeta.registerCalls).toHaveLength(1);
    expect(fakeMeta.subscribeCalls).toHaveLength(0);
    expect(fakeMeta.detailCalls).toHaveLength(0);

    const prisma = getPrisma(app);
    const row = await prisma.whatsAppConnection.findUnique({
      where: { organizationId_companyId: { organizationId: admin.organizationId, companyId: admin.companyId } },
    });
    expect(row).toBeNull();
  });

  it('a retry against the same phone number reuses the exact same PIN (idempotent re-registration), and never creates a second connection row', async () => {
    const admin = await authenticatedMember('COMPANY_ADMIN');
    const wabaId = uniqueDigits('e');
    const phoneNumberId = uniqueDigits('f');
    fakeMeta.wabaPhoneNumbers[wabaId] = [{ id: phoneNumberId, displayPhoneNumber: '+1 555-0122' }];

    const first = await request(app.getHttpServer())
      .post('/whatsapp/connection/embedded-signup/hosted-complete')
      .set('Cookie', admin.cookie)
      .send({ wabaId });
    expect(first.status).toBe(200);
    const firstConnectionId = first.body.connection.id;
    const firstPin = fakeMeta.registerCalls[0]!.pin;

    const second = await request(app.getHttpServer())
      .post('/whatsapp/connection/embedded-signup/hosted-complete')
      .set('Cookie', admin.cookie)
      .send({ wabaId });
    expect(second.status).toBe(200);

    expect(second.body.connection.id).toBe(firstConnectionId);
    expect(fakeMeta.registerCalls).toHaveLength(2);
    expect(fakeMeta.registerCalls[1]!.pin).toBe(firstPin);
    expect(fakeMeta.subscribeCalls).toHaveLength(2);

    const prisma = getPrisma(app);
    const rows = await prisma.whatsAppConnection.findMany({
      where: { organizationId: admin.organizationId, companyId: admin.companyId },
    });
    expect(rows).toHaveLength(1);
  });

  it('when the popup happens to include a code, the code-exchange path is used instead of the system-user token', async () => {
    const admin = await authenticatedMember('COMPANY_ADMIN');
    const wabaId = uniqueDigits('3');
    const phoneNumberId = uniqueDigits('4');
    fakeMeta.wabaPhoneNumbers[wabaId] = [{ id: phoneNumberId, displayPhoneNumber: '+1 555-0177' }];

    const res = await request(app.getHttpServer())
      .post('/whatsapp/connection/embedded-signup/hosted-complete')
      .set('Cookie', admin.cookie)
      .send({ wabaId, phoneNumberId, code: 'fake-hosted-flow-code' });

    expect(res.status).toBe(200);
    expect(fakeMeta.exchangedCodes).toContain('fake-hosted-flow-code');
    expect(fakeMeta.wabaAccessCalls).toEqual([{ wabaId, accessToken: 'FAKE-EXCHANGED-CODE-TOKEN' }]);
    expect(fakeMeta.subscribeCalls).toEqual([{ wabaId, accessToken: 'FAKE-EXCHANGED-CODE-TOKEN' }]);
  });

  it('validates that a client-supplied phoneNumberId actually belongs to the reported WABA', async () => {
    const admin = await authenticatedMember('COMPANY_ADMIN');
    const wabaId = uniqueDigits('5');
    fakeMeta.wabaPhoneNumbers[wabaId] = [{ id: uniqueDigits('6') }];

    const res = await request(app.getHttpServer())
      .post('/whatsapp/connection/embedded-signup/hosted-complete')
      .set('Cookie', admin.cookie)
      .send({ wabaId, phoneNumberId: 'not-actually-on-this-waba' });

    expect(res.status).toBe(409);
    expect(fakeMeta.subscribeCalls).toHaveLength(0);
  });

  it('rejects when the WABA has no phone numbers yet', async () => {
    const admin = await authenticatedMember('COMPANY_ADMIN');
    const wabaId = uniqueDigits('7');
    fakeMeta.wabaPhoneNumbers[wabaId] = [];

    const res = await request(app.getHttpServer())
      .post('/whatsapp/connection/embedded-signup/hosted-complete')
      .set('Cookie', admin.cookie)
      .send({ wabaId });

    expect(res.status).toBe(409);
  });

  it('rejects when the WABA has multiple phone numbers and none was specified', async () => {
    const admin = await authenticatedMember('COMPANY_ADMIN');
    const wabaId = uniqueDigits('8');
    fakeMeta.wabaPhoneNumbers[wabaId] = [{ id: uniqueDigits('1') }, { id: uniqueDigits('2') }];

    const res = await request(app.getHttpServer())
      .post('/whatsapp/connection/embedded-signup/hosted-complete')
      .set('Cookie', admin.cookie)
      .send({ wabaId });

    expect(res.status).toBe(409);
  });

  it('fails closed and never overwrites an existing manual connection when Meta rejects WABA access', async () => {
    const admin = await authenticatedMember('COMPANY_ADMIN');
    const manualPayload = {
      phoneNumberId: uniqueDigits('9'),
      wabaId: `manual${uniqueDigits('1')}`.slice(0, 15),
      accessToken: 'EAAG' + 'x'.repeat(40),
      webhookVerifyToken: 'a-verify-token-value',
    };
    // Manual setup verifies ownership with Meta before persisting, so the
    // double must report this WABA as owning the number the precondition
    // claims. Only a *verified* manual connection is a meaningful subject
    // for "the hosted flow must not overwrite it".
    fakeMeta.wabaPhoneNumbers[manualPayload.wabaId] = [{ id: manualPayload.phoneNumberId }];
    await request(app.getHttpServer())
      .post('/whatsapp/connection/manual')
      .set('Cookie', admin.cookie)
      .send(manualPayload);

    fakeMeta.wabaAccessShouldFail = true;
    const wabaId = uniqueDigits('2');

    const res = await request(app.getHttpServer())
      .post('/whatsapp/connection/embedded-signup/hosted-complete')
      .set('Cookie', admin.cookie)
      .send({ wabaId });

    expect(res.status).toBe(409);

    const prisma = getPrisma(app);
    const row = await prisma.whatsAppConnection.findUnique({
      where: { organizationId_companyId: { organizationId: admin.organizationId, companyId: admin.companyId } },
    });
    expect(row!.connectionMethod).toBe('MANUAL');
    expect(row!.phoneNumberId).toBe(manualPayload.phoneNumberId);
  });

  it('fails closed and never overwrites an existing manual connection when the webhook subscription fails', async () => {
    const admin = await authenticatedMember('COMPANY_ADMIN');
    const manualPayload = {
      phoneNumberId: uniqueDigits('3'),
      wabaId: `manual${uniqueDigits('4')}`.slice(0, 15),
      accessToken: 'EAAG' + 'y'.repeat(40),
      webhookVerifyToken: 'a-verify-token-value',
    };
    // Manual setup verifies ownership with Meta before persisting, so the
    // double must report this WABA as owning the number the precondition
    // claims. Only a *verified* manual connection is a meaningful subject
    // for "the hosted flow must not overwrite it".
    fakeMeta.wabaPhoneNumbers[manualPayload.wabaId] = [{ id: manualPayload.phoneNumberId }];
    await request(app.getHttpServer())
      .post('/whatsapp/connection/manual')
      .set('Cookie', admin.cookie)
      .send(manualPayload);

    const wabaId = uniqueDigits('5');
    fakeMeta.wabaPhoneNumbers[wabaId] = [{ id: uniqueDigits('6') }];
    fakeMeta.subscribeShouldFail = true;

    const res = await request(app.getHttpServer())
      .post('/whatsapp/connection/embedded-signup/hosted-complete')
      .set('Cookie', admin.cookie)
      .send({ wabaId });

    expect(res.status).toBe(409);

    const prisma = getPrisma(app);
    const row = await prisma.whatsAppConnection.findUnique({
      where: { organizationId_companyId: { organizationId: admin.organizationId, companyId: admin.companyId } },
    });
    expect(row!.connectionMethod).toBe('MANUAL');
    expect(row!.phoneNumberId).toBe(manualPayload.phoneNumberId);
  });

  it('VIEWER cannot complete hosted Embedded Signup', async () => {
    const viewer = await authenticatedMember('VIEWER');
    const res = await request(app.getHttpServer())
      .post('/whatsapp/connection/embedded-signup/hosted-complete')
      .set('Cookie', viewer.cookie)
      .send({ wabaId: uniqueDigits('7') });
    expect(res.status).toBe(403);
    expect(fakeMeta.wabaAccessCalls).toHaveLength(0);
  });

  it('rejects a malformed body (missing wabaId)', async () => {
    const admin = await authenticatedMember('COMPANY_ADMIN');
    const res = await request(app.getHttpServer())
      .post('/whatsapp/connection/embedded-signup/hosted-complete')
      .set('Cookie', admin.cookie)
      .send({});
    expect(res.status).toBe(400);
  });
});
