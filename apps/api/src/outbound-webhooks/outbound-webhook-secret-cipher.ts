import { Injectable } from '@nestjs/common';
import type { Prisma } from '@cloudvision/database';
import {
  createCredentialEncryptionProvider,
  type CredentialEncryptionProvider,
  type EncryptedPayload,
} from '@cloudvision/shared';
import { loadEnv } from '../env';

const PURPOSE = 'outbound_webhook_signing_secret';

export interface StoredSecret {
  secretEncrypted: string;
  secretEncryptionMetadata: Prisma.InputJsonValue;
}

/**
 * Encrypts webhook signing secrets with the same AES-256-GCM provider that
 * protects WhatsApp access tokens. The ciphertext is bound (as associated
 * data) to the company and the subscription id, so it cannot be decrypted if
 * copied onto another subscription or tenant. `connectionId` in the shared
 * EncryptionContext is the binding slot for the owning row's id.
 */
@Injectable()
export class OutboundWebhookSecretCipher {
  private readonly provider: CredentialEncryptionProvider;

  public constructor() {
    const env = loadEnv();
    this.provider = createCredentialEncryptionProvider({
      provider: env.CREDENTIAL_ENCRYPTION_PROVIDER,
      encryptionKey: env.CREDENTIAL_ENCRYPTION_KEY,
      nodeEnv: env.NODE_ENV,
    });
  }

  public async encrypt(secret: string, companyId: string, subscriptionId: string): Promise<StoredSecret> {
    const { ciphertext, ...metadata } = await this.provider.encrypt(secret, {
      companyId,
      connectionId: subscriptionId,
      purpose: PURPOSE,
    });
    return { secretEncrypted: ciphertext, secretEncryptionMetadata: metadata };
  }

  public decrypt(
    stored: { secretEncrypted: string; secretEncryptionMetadata: unknown },
    companyId: string,
    subscriptionId: string,
  ): Promise<string> {
    const metadata = stored.secretEncryptionMetadata as Omit<EncryptedPayload, 'ciphertext'>;
    return this.provider.decrypt(
      { ...metadata, ciphertext: stored.secretEncrypted },
      { companyId, connectionId: subscriptionId, purpose: PURPOSE },
    );
  }
}
