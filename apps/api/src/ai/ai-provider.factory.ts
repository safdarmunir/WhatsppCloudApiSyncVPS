import { Injectable, Logger } from '@nestjs/common';
import type { AiProviderConfig } from '@cloudvision/database';
import type { AiProviderName } from '@cloudvision/shared';
import { loadEnv } from '../env';
import { AiProviderError, type AiProvider } from './ai-provider';
import { AiProviderKeyCipher } from './ai-provider-key.cipher';
import { AnthropicProvider } from './providers/anthropic.provider';
import { GeminiProvider } from './providers/gemini.provider';
import { LOCAL_MOCK_API_KEY, LocalMockAiProvider } from './providers/local-mock.provider';
import { OllamaProvider } from './providers/ollama.provider';
import { OpenAiProvider } from './providers/openai.provider';

/**
 * Turns a workspace's stored provider configuration into a usable adapter.
 *
 * This is the only place a vendor class is constructed and the only place a
 * decrypted key exists — it lives in the adapter for the duration of one
 * call and is never returned, logged or attached to an error. Everything
 * above (AiResponseService, the automation node, the controllers) works
 * against the AiProvider interface alone.
 */
@Injectable()
export class AiProviderFactory {
  private readonly logger = new Logger(AiProviderFactory.name);

  /**
   * Shared mock instances, keyed by provider, so a test can script the
   * adapter the service will use. Only ever populated in local-mock mode.
   */
  private readonly mocks = new Map<AiProviderName, LocalMockAiProvider>();

  public constructor(private readonly cipher: AiProviderKeyCipher) {}

  /** True when this deployment may use the deterministic local provider. */
  public get localMockEnabled(): boolean {
    // env.ts refuses AI_LOCAL_MOCK=true when NODE_ENV=production, so this can
    // never be true in production however the workspace is configured.
    return loadEnv().AI_LOCAL_MOCK;
  }

  /** The mock a test can script. Throws if the deployment forbids mock mode. */
  public mockFor(provider: AiProviderName = 'OPENAI'): LocalMockAiProvider {
    if (!this.localMockEnabled) {
      throw new Error('The local AI mock is disabled in this environment.');
    }
    let mock = this.mocks.get(provider);
    if (!mock) {
      mock = new LocalMockAiProvider(provider);
      this.mocks.set(provider, mock);
    }
    return mock;
  }

  /**
   * Builds the adapter for a stored configuration. Callers get a working
   * provider or a normalised AiProviderError — never a half-configured one.
   */
  public async create(config: AiProviderConfig | null): Promise<AiProvider> {
    if (!config || !config.encryptedApiKey) {
      throw new AiProviderError('ai_provider_not_configured', 'This workspace has not connected an AI provider.');
    }

    let apiKey: string;
    try {
      apiKey = await this.cipher.decrypt(config, config.companyId, config.id);
    } catch (error) {
      // A key that cannot be decrypted (rotated encryption key, corrupt row)
      // is a configuration failure, not a vendor failure.
      this.logger.error(
        `AI provider key for company ${config.companyId} could not be decrypted: ${
          error instanceof Error ? error.message : 'unknown'
        }`,
      );
      throw new AiProviderError('ai_provider_not_configured', 'The stored AI provider key could not be read.');
    }

    return this.fromKey(config.provider, apiKey);
  }

  /**
   * Builds an adapter from a plaintext key. Used by `create` and by "Test
   * connection", which verifies a key before it is ever stored.
   */
  public fromKey(provider: AiProviderName, apiKey: string): AiProvider {
    if (this.localMockEnabled && apiKey === LOCAL_MOCK_API_KEY) {
      return this.mockFor(provider);
    }
    switch (provider) {
      case 'OPENAI':
        return new OpenAiProvider(apiKey);
      case 'ANTHROPIC':
        return new AnthropicProvider(apiKey);
      case 'GEMINI':
        return new GeminiProvider(apiKey);
      case 'OLLAMA':
        return new OllamaProvider(apiKey);
      default:
        throw new AiProviderError('ai_provider_not_configured', 'Unknown AI provider.');
    }
  }
}
