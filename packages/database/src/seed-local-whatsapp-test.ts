/**
 * LOCAL DEVELOPMENT / TESTING ONLY.
 *
 * Seeds a fake, non-Meta WhatsApp connection (status CONNECTED, obviously
 * fake ids/token) plus one APPROVED template with a fake metaTemplateId,
 * on the same reviewer organization/company used throughout local dev
 * (see seed.ts). This exists purely so the Templates page's Meta-aware
 * delete flow can be exercised end-to-end locally without a real WABA —
 * the API only actually skips the real Meta call for this exact fake
 * access token when META_GRAPH_MOCK=true (see
 * meta-graph-client.local-mock.ts and whatsapp.module.ts), and that flag
 * is rejected outright whenever NODE_ENV=production (see env.ts).
 *
 * Idempotent — safe to run any number of times (upserts, never duplicates).
 */
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { config as loadDotenv } from 'dotenv';
import { createCredentialEncryptionProvider, maskToken, type EncryptedPayload } from '@cloudvision/shared';
import { getPrismaClient } from './client';
import { seedReviewer } from './seed';

loadDotenv({ path: path.resolve(__dirname, '../../../.env') });

/** Must match LOCAL_TEST_ACCESS_TOKEN in apps/api/src/whatsapp/meta-graph-client.local-mock.ts — the one value the mock intercepts. Never a real Meta credential. */
const LOCAL_TEST_ACCESS_TOKEN = 'local-test-token';
const LOCAL_TEST_VERIFY_TOKEN = 'local-test-verify-token';
const LOCAL_TEST_WABA_ID = 'local-test-waba';
const LOCAL_TEST_PHONE_NUMBER_ID = 'local-test-phone';
const LOCAL_TEST_DISPLAY_PHONE_NUMBER = '+15550000000';
const LOCAL_TEST_VERIFIED_NAME = 'Local Test WhatsApp';
const LOCAL_TEST_META_TEMPLATE_ID = 'local-meta-template-001';
const LOCAL_TEST_TEMPLATE_NAME = 'local_test_template';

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

export async function seedLocalWhatsAppTest(): Promise<{
  connectionId: string;
  templateId: string;
}> {
  const nodeEnv = process.env.NODE_ENV ?? 'development';
  if (nodeEnv === 'production') {
    throw new Error('seedLocalWhatsAppTest must never run when NODE_ENV=production.');
  }

  const { userId, organizationId, companyId } = await seedReviewer();

  const encryptionProvider = createCredentialEncryptionProvider({
    provider: process.env.CREDENTIAL_ENCRYPTION_PROVIDER ?? 'development',
    encryptionKey: process.env.CREDENTIAL_ENCRYPTION_KEY,
    nodeEnv,
  });

  const prisma = getPrismaClient();

  const result = await prisma.$transaction(async (tx) => {
    const existingConnection = await tx.whatsAppConnection.findUnique({
      where: { organizationId_companyId: { organizationId, companyId } },
    });
    const connectionId = existingConnection?.id ?? randomUUID();

    const accessTokenPayload = await encryptionProvider.encrypt(LOCAL_TEST_ACCESS_TOKEN, {
      companyId,
      connectionId,
      purpose: 'whatsapp_access_token',
    });
    const verifyTokenPayload = await encryptionProvider.encrypt(LOCAL_TEST_VERIFY_TOKEN, {
      companyId,
      connectionId,
      purpose: 'whatsapp_webhook_verify_token',
    });

    const connectionData = {
      connectionMethod: 'MANUAL' as const,
      status: 'CONNECTED' as const,
      wabaId: LOCAL_TEST_WABA_ID,
      phoneNumberId: LOCAL_TEST_PHONE_NUMBER_ID,
      displayPhoneNumber: LOCAL_TEST_DISPLAY_PHONE_NUMBER,
      verifiedDisplayName: LOCAL_TEST_VERIFIED_NAME,
      encryptedAccessToken: accessTokenPayload.ciphertext,
      accessTokenEncryptionMetadata: toMetadata(accessTokenPayload),
      accessTokenMaskedHint: maskToken(LOCAL_TEST_ACCESS_TOKEN),
      webhookVerifyTokenEncrypted: verifyTokenPayload.ciphertext,
      webhookVerifyTokenEncryptionMetadata: toMetadata(verifyTokenPayload),
      webhookSubscriptionStatus: 'ACTIVE' as const,
      lastMetaApiSuccessAt: new Date(),
      createdByUserId: userId,
    };

    const connection = existingConnection
      ? await tx.whatsAppConnection.update({ where: { id: existingConnection.id }, data: connectionData })
      : await tx.whatsAppConnection.create({
          data: { id: connectionId, organizationId, companyId, ...connectionData },
        });

    const template = await tx.whatsAppTemplate.upsert({
      where: {
        organizationId_companyId_name_language: {
          organizationId,
          companyId,
          name: LOCAL_TEST_TEMPLATE_NAME,
          language: 'en_US',
        },
      },
      update: {
        connectionId: connection.id,
        metaTemplateId: LOCAL_TEST_META_TEMPLATE_ID,
        category: 'UTILITY',
        status: 'APPROVED',
        components: [
          {
            type: 'BODY',
            text: 'This is a local test template used to verify the delete flow. Reply STOP to opt out.',
          },
        ],
        statusReason: null,
        lastSyncedAt: new Date(),
      },
      create: {
        organizationId,
        companyId,
        connectionId: connection.id,
        metaTemplateId: LOCAL_TEST_META_TEMPLATE_ID,
        name: LOCAL_TEST_TEMPLATE_NAME,
        language: 'en_US',
        category: 'UTILITY',
        status: 'APPROVED',
        components: [
          {
            type: 'BODY',
            text: 'This is a local test template used to verify the delete flow. Reply STOP to opt out.',
          },
        ],
        createdByUserId: userId,
        lastSyncedAt: new Date(),
      },
    });

    await tx.auditEvent.create({
      data: {
        organizationId,
        companyId,
        actorUserId: userId,
        action: 'local_dev_seed.whatsapp_test_fixture_upserted',
        entityType: 'whatsapp_connection',
        entityId: connection.id,
        metadata: { templateId: template.id, templateName: template.name },
      },
    });

    return { connectionId: connection.id, templateId: template.id };
  });

  return result;
}

if (require.main === module) {
  seedLocalWhatsAppTest()
    .then((result) => {
      // eslint-disable-next-line no-console
      console.log(
        `Local WhatsApp test fixture seeded: connection=${result.connectionId} template=${result.templateId}`,
      );
      return getPrismaClient().$disconnect();
    })
    .catch(async (error: unknown) => {
      console.error('Local WhatsApp test fixture seed failed:', error);
      await getPrismaClient().$disconnect();
      process.exit(1);
    });
}
