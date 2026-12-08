import { Injectable } from '@nestjs/common';
import type { Prisma } from '@cloudvision/database';
import {
  createCredentialEncryptionProvider,
  maskToken,
  type CredentialEncryptionProvider,
  type EncryptedPayload,
} from '@cloudvision/shared';
import { loadEnv } from '../env';

const PURPOSE = 'ai_provider_api_key';

export interface StoredAiKey {
  encryptedApiKey: string;
  apiKeyEncryptionMetadata: Prisma.InputJsonValue;
  apiKeyMaskedHint: string;
}

/**
 * Encrypts AI provider API keys with the same AES-256-GCM provider that
 * protects WhatsApp access tokens and outbound webhook signing secrets —
 * deliberately reusing that facility rather than inventing a second one for
 * AI.
 *
 * The ciphertext is bound (as associated data) to the company and the config
 * row id, so a key copied onto another workspace's row cannot be decrypted.
 * The masked hint is computed once at write time, which is why the API never
 * has to decrypt a key merely to show it.
 */
@Injectable()
export class AiProviderKeyCipher {
  private readonly provider: CredentialEncryptionProvider;

  public constructor() {
    const env = loadEnv();
    this.provider = createCredentialEncryptionProvider({
      provider: env.CREDENTIAL_ENCRYPTION_PROVIDER,
      encryptionKey: env.CREDENTIAL_ENCRYPTION_KEY,
      nodeEnv: env.NODE_ENV,
    });
  }

  public async encrypt(apiKey: string, companyId: string, configId: string): Promise<StoredAiKey> {
    const { ciphertext, ...metadata } = await this.provider.encrypt(apiKey, {
      companyId,
      connectionId: configId,
      purpose: PURPOSE,
    });
    return {
      encryptedApiKey: ciphertext,
      apiKeyEncryptionMetadata: metadata,
      apiKeyMaskedHint: maskToken(apiKey),
    };
  }

  public decrypt(
    stored: { encryptedApiKey: string | null; apiKeyEncryptionMetadata: unknown },
    companyId: string,
    configId: string,
  ): Promise<string> {
    if (!stored.encryptedApiKey) {
      throw new Error('This workspace has no stored AI provider key.');
    }
    const metadata = stored.apiKeyEncryptionMetadata as Omit<EncryptedPayload, 'ciphertext'>;
    return this.provider.decrypt(
      { ...metadata, ciphertext: stored.encryptedApiKey },
      { companyId, connectionId: configId, purpose: PURPOSE },
    );
  }
}
