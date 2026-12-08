import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  createCredentialEncryptionProvider,
  DevelopmentEncryptionProvider,
  EnvKeyEncryptionProvider,
  type CredentialEncryptionProvider,
  type EncryptionContext,
} from './encryption';

const testKey = randomBytes(32).toString('base64');
const otherKey = randomBytes(32).toString('base64');

function context(overrides: Partial<EncryptionContext> = {}): EncryptionContext {
  return {
    companyId: 'company-1',
    connectionId: 'connection-1',
    purpose: 'whatsapp_access_token',
    ...overrides,
  };
}

/**
 * Runs the full symmetric-key behavior contract against a given provider
 * class — both `DevelopmentEncryptionProvider` and `EnvKeyEncryptionProvider`
 * share the same AES-256-GCM implementation and must behave identically.
 */
function describeSymmetricProvider(
  describeLabel: string,
  expectedProviderName: string,
  create: (options: { key: string; keyVersion?: string }) => CredentialEncryptionProvider,
) {
  describe(describeLabel, () => {
    it(`identifies itself as "${expectedProviderName}"`, () => {
      const provider = create({ key: testKey });
      expect(provider.providerName).toBe(expectedProviderName);
    });

    it('round-trips plaintext (encrypt/decrypt)', async () => {
      const provider = create({ key: testKey });
      const payload = await provider.encrypt('super-secret-token', context());
      expect(payload.ciphertext).not.toContain('super-secret-token');
      const plaintext = await provider.decrypt(payload, context());
      expect(plaintext).toBe('super-secret-token');
    });

    it('never stores the plaintext inside the payload', async () => {
      const provider = create({ key: testKey });
      const payload = await provider.encrypt('another-secret-value', context());
      const serialized = JSON.stringify(payload);
      expect(serialized).not.toContain('another-secret-value');
    });

    it('produces different ciphertext for the same plaintext each time (fresh random IV)', async () => {
      const provider = create({ key: testKey });
      const first = await provider.encrypt('same-plaintext-value', context());
      const second = await provider.encrypt('same-plaintext-value', context());
      expect(first.ciphertext).not.toBe(second.ciphertext);
      expect(first.iv).not.toBe(second.iv);
      // Both must still decrypt back to the original value.
      expect(await provider.decrypt(first, context())).toBe('same-plaintext-value');
      expect(await provider.decrypt(second, context())).toBe('same-plaintext-value');
    });

    it('the IV is 12 bytes and the auth tag is 16 bytes', async () => {
      const provider = create({ key: testKey });
      const payload = await provider.encrypt('secret', context());
      expect(Buffer.from(payload.iv, 'base64')).toHaveLength(12);
      expect(Buffer.from(payload.authTag, 'base64')).toHaveLength(16);
    });

    it('fails to decrypt with the wrong key', async () => {
      const encrypter = create({ key: testKey });
      const decrypter = create({ key: otherKey });
      const payload = await encrypter.encrypt('secret', context());
      await expect(decrypter.decrypt(payload, context())).rejects.toThrow();
    });

    it('rejects decryption when the associated data (company) differs', async () => {
      const provider = create({ key: testKey });
      const payload = await provider.encrypt('secret', context({ companyId: 'company-1' }));
      await expect(
        provider.decrypt(payload, context({ companyId: 'company-2' })),
      ).rejects.toThrow();
    });

    it('rejects decryption when the purpose differs', async () => {
      const provider = create({ key: testKey });
      const payload = await provider.encrypt(
        'secret',
        context({ purpose: 'whatsapp_access_token' }),
      );
      await expect(
        provider.decrypt(payload, context({ purpose: 'whatsapp_webhook_verify_token' })),
      ).rejects.toThrow();
    });

    it('rejects a tampered ciphertext', async () => {
      const provider = create({ key: testKey });
      const payload = await provider.encrypt('secret', context());
      const tampered = { ...payload, ciphertext: Buffer.from('tampered-data').toString('base64') };
      await expect(provider.decrypt(tampered, context())).rejects.toThrow();
    });

    it('rejects a tampered auth tag', async () => {
      const provider = create({ key: testKey });
      const payload = await provider.encrypt('secret', context());
      const tampered = { ...payload, authTag: Buffer.alloc(16, 7).toString('base64') };
      await expect(provider.decrypt(tampered, context())).rejects.toThrow();
    });

    it('rejects a malformed payload missing required fields', async () => {
      const provider = create({ key: testKey });
      await expect(
        provider.decrypt(
          {
            ciphertext: '',
            iv: '',
            authTag: '',
            algorithm: 'aes-256-gcm',
            keyVersion: 'x',
            schemaVersion: 1,
          },
          context(),
        ),
      ).rejects.toThrow(/malformed/i);
    });

    it('rejects a payload with a wrong-length iv field safely (no uncaught exception)', async () => {
      const provider = create({ key: testKey });
      const payload = await provider.encrypt('secret', context());
      // A single base64 character can never decode to the required 12 bytes.
      await expect(provider.decrypt({ ...payload, iv: 'x' }, context())).rejects.toThrow(
        /malformed/i,
      );
    });

    it('rejects an unsupported algorithm label', async () => {
      const provider = create({ key: testKey });
      const payload = await provider.encrypt('secret', context());
      await expect(
        provider.decrypt({ ...payload, algorithm: 'aes-128-cbc' }, context()),
      ).rejects.toThrow(/algorithm/i);
    });

    it('rejects a key that is not exactly 32 bytes once decoded', () => {
      expect(() => create({ key: Buffer.from('too-short').toString('base64') })).toThrow(
        /32 bytes/,
      );
      expect(() => create({ key: Buffer.alloc(33).toString('base64') })).toThrow(/32 bytes/);
    });

    it('rejects an empty key', () => {
      expect(() => create({ key: '' })).toThrow(/32 bytes/);
    });
  });
}

describeSymmetricProvider(
  'DevelopmentEncryptionProvider',
  'development',
  (options) => new DevelopmentEncryptionProvider(options),
);

describeSymmetricProvider(
  'EnvKeyEncryptionProvider',
  'env-key',
  (options) => new EnvKeyEncryptionProvider(options),
);

describe('createCredentialEncryptionProvider', () => {
  it('builds a development provider outside production', () => {
    const provider = createCredentialEncryptionProvider({
      provider: 'development',
      encryptionKey: testKey,
      nodeEnv: 'development',
    });
    expect(provider.providerName).toBe('development');
  });

  it('refuses the development provider in production', () => {
    expect(() =>
      createCredentialEncryptionProvider({
        provider: 'development',
        encryptionKey: testKey,
        nodeEnv: 'production',
      }),
    ).toThrow(/production/);
  });

  it('requires an encryption key when using the development provider', () => {
    expect(() =>
      createCredentialEncryptionProvider({ provider: 'development', nodeEnv: 'development' }),
    ).toThrow(/CREDENTIAL_ENCRYPTION_KEY/);
  });

  it('builds an env-key provider when NODE_ENV=production (production accepts env-key)', () => {
    const provider = createCredentialEncryptionProvider({
      provider: 'env-key',
      encryptionKey: testKey,
      nodeEnv: 'production',
    });
    expect(provider.providerName).toBe('env-key');
  });

  it('also builds an env-key provider outside production', () => {
    const provider = createCredentialEncryptionProvider({
      provider: 'env-key',
      encryptionKey: testKey,
      nodeEnv: 'development',
    });
    expect(provider.providerName).toBe('env-key');
  });

  it('requires an encryption key when using the env-key provider', () => {
    expect(() =>
      createCredentialEncryptionProvider({ provider: 'env-key', nodeEnv: 'production' }),
    ).toThrow(/CREDENTIAL_ENCRYPTION_KEY/);
  });

  it('still refuses the development provider in production even when env-key is available (production still rejects development)', () => {
    expect(() =>
      createCredentialEncryptionProvider({
        provider: 'development',
        encryptionKey: testKey,
        nodeEnv: 'production',
      }),
    ).toThrow(/production/);
  });

  it('reports the kms provider as not yet implemented rather than pretending to work', () => {
    expect(() =>
      createCredentialEncryptionProvider({ provider: 'kms', nodeEnv: 'production' }),
    ).toThrow(/no implementation/i);
  });

  it('does not claim to implement kms in the env-key path', () => {
    const provider = createCredentialEncryptionProvider({
      provider: 'env-key',
      encryptionKey: testKey,
      nodeEnv: 'production',
    });
    expect(provider.providerName).not.toBe('kms');
  });

  it('rejects an unknown provider name', () => {
    expect(() =>
      createCredentialEncryptionProvider({ provider: 'bogus', nodeEnv: 'development' }),
    ).toThrow(/Unknown/);
  });
});
