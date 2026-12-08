import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH_BYTES = 12;
const AUTH_TAG_LENGTH_BYTES = 16;
const SCHEMA_VERSION = 1;

export interface EncryptedPayload {
  ciphertext: string;
  iv: string;
  authTag: string;
  algorithm: string;
  keyVersion: string;
  schemaVersion: number;
}

/**
 * Binds ciphertext to the exact row/purpose it belongs to via AES-GCM
 * associated data, so a valid ciphertext copied to another company,
 * connection, or field will fail to decrypt (see AUDIT_AND_BUILD_PLAN.md §7,
 * §10, fixing the WACRM-audit-flagged lack of AAD binding).
 */
export interface EncryptionContext {
  companyId: string;
  connectionId: string;
  purpose: string;
}

export interface CredentialEncryptionProvider {
  readonly providerName: string;
  encrypt(plaintext: string, context: EncryptionContext): Promise<EncryptedPayload>;
  decrypt(payload: EncryptedPayload, context: EncryptionContext): Promise<string>;
}

function buildAssociatedData(context: EncryptionContext): Buffer {
  return Buffer.from(
    `${context.companyId}:${context.connectionId}:${context.purpose}:v${SCHEMA_VERSION}`,
    'utf8',
  );
}

function parseKey(base64Key: string): Buffer {
  let key: Buffer;
  try {
    key = Buffer.from(base64Key, 'base64');
  } catch {
    throw new Error('CREDENTIAL_ENCRYPTION_KEY must be valid base64.');
  }
  if (key.length !== 32) {
    throw new Error(
      `CREDENTIAL_ENCRYPTION_KEY must decode to exactly 32 bytes, got ${key.length}.`,
    );
  }
  return key;
}

/**
 * Shared AES-256-GCM implementation for every symmetric-key provider
 * (`development`, `env-key`) — a single key from the environment encrypts
 * everything. A fresh cryptographically random 12-byte IV is generated for
 * every call to `encrypt`, so the same plaintext never produces the same
 * ciphertext twice. The auth tag, algorithm, key version, and a schema
 * version travel alongside the ciphertext (never the key itself) so a
 * future migration to a new algorithm/provider can recognize and
 * re-encrypt old payloads without ambiguity.
 *
 * Never logs plaintext, the key, ciphertext, or any decrypted value —
 * callers must uphold the same discipline with whatever this returns.
 */
class SymmetricKeyEncryptionProvider implements CredentialEncryptionProvider {
  private readonly key: Buffer;
  private readonly keyVersion: string;

  public constructor(
    public readonly providerName: string,
    rawKey: string,
    keyVersion: string,
  ) {
    this.key = parseKey(rawKey);
    this.keyVersion = keyVersion;
  }

  public async encrypt(plaintext: string, context: EncryptionContext): Promise<EncryptedPayload> {
    const iv = randomBytes(IV_LENGTH_BYTES);
    const cipher = createCipheriv(ALGORITHM, this.key, iv);
    cipher.setAAD(buildAssociatedData(context));
    const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const authTag = cipher.getAuthTag();
    return {
      ciphertext: ciphertext.toString('base64'),
      iv: iv.toString('base64'),
      authTag: authTag.toString('base64'),
      algorithm: ALGORITHM,
      keyVersion: this.keyVersion,
      schemaVersion: SCHEMA_VERSION,
    };
  }

  public async decrypt(payload: EncryptedPayload, context: EncryptionContext): Promise<string> {
    if (!payload || typeof payload !== 'object') {
      throw new Error('Malformed encrypted payload.');
    }
    if (payload.algorithm !== ALGORITHM) {
      throw new Error(`Unsupported encryption algorithm: ${String(payload.algorithm)}`);
    }
    if (payload.schemaVersion !== SCHEMA_VERSION) {
      throw new Error(`Unsupported credential schema version: ${String(payload.schemaVersion)}`);
    }
    if (!payload.ciphertext || !payload.iv || !payload.authTag) {
      throw new Error('Malformed encrypted payload: missing ciphertext, iv, or authTag.');
    }

    let iv: Buffer;
    let authTag: Buffer;
    let ciphertext: Buffer;
    try {
      iv = Buffer.from(payload.iv, 'base64');
      authTag = Buffer.from(payload.authTag, 'base64');
      ciphertext = Buffer.from(payload.ciphertext, 'base64');
    } catch {
      throw new Error('Malformed encrypted payload: fields are not valid base64.');
    }

    if (iv.length !== IV_LENGTH_BYTES) {
      throw new Error(`Malformed encrypted payload: IV must be ${IV_LENGTH_BYTES} bytes.`);
    }
    if (authTag.length !== AUTH_TAG_LENGTH_BYTES) {
      throw new Error(
        `Malformed encrypted payload: authentication tag must be ${AUTH_TAG_LENGTH_BYTES} bytes.`,
      );
    }

    const decipher = createDecipheriv(ALGORITHM, this.key, iv);
    decipher.setAAD(buildAssociatedData(context));
    decipher.setAuthTag(authTag);

    try {
      const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
      return plaintext.toString('utf8');
    } catch {
      // node:crypto's own error here can include internal OpenSSL details;
      // never propagate it (and never log the ciphertext/key) — a generic,
      // safe message covers both a wrong key and a tampered payload.
      throw new Error(
        'Failed to decrypt credential: authentication failed or payload is corrupted.',
      );
    }
  }
}

/**
 * Local development only: rejected outright when `NODE_ENV=production`
 * (see createCredentialEncryptionProvider). Functionally identical to
 * EnvKeyEncryptionProvider — the separate name/class exists so the two
 * remain independently selectable and the "not for production" intent is
 * explicit at the type level, not just in a runtime check.
 */
export class DevelopmentEncryptionProvider extends SymmetricKeyEncryptionProvider {
  public constructor(options: { key: string; keyVersion?: string }) {
    super('development', options.key, options.keyVersion ?? 'development-1');
  }
}

/**
 * Production-ready symmetric-key provider backed by a single key supplied
 * through `CREDENTIAL_ENCRYPTION_KEY` (base64, exactly 32 bytes). This is
 * not a KMS/envelope-encryption integration — there is no per-credential
 * data key, no managed key rotation, and no cloud-side audit trail. It is
 * the minimum viable production posture (a real secret, out of source
 * control, authenticated encryption, versioned payloads) and can be
 * migrated later to a KMS-backed CredentialEncryptionProvider without any
 * caller-visible change, using `keyVersion` to distinguish old and new
 * ciphertext during the migration.
 */
export class EnvKeyEncryptionProvider extends SymmetricKeyEncryptionProvider {
  public constructor(options: { key: string; keyVersion?: string }) {
    super('env-key', options.key, options.keyVersion ?? 'env-key-1');
  }
}

export interface CreateCredentialEncryptionProviderOptions {
  provider: string;
  encryptionKey?: string;
  nodeEnv: string;
}

export function createCredentialEncryptionProvider(
  options: CreateCredentialEncryptionProviderOptions,
): CredentialEncryptionProvider {
  if (options.provider === 'development') {
    if (options.nodeEnv === 'production') {
      throw new Error(
        'CREDENTIAL_ENCRYPTION_PROVIDER=development is rejected when NODE_ENV=production. ' +
          'Use "env-key" or a KMS-backed provider.',
      );
    }
    if (!options.encryptionKey) {
      throw new Error('CREDENTIAL_ENCRYPTION_KEY is required when using the development provider.');
    }
    return new DevelopmentEncryptionProvider({ key: options.encryptionKey });
  }

  if (options.provider === 'env-key') {
    if (!options.encryptionKey) {
      throw new Error('CREDENTIAL_ENCRYPTION_KEY is required when using the env-key provider.');
    }
    return new EnvKeyEncryptionProvider({ key: options.encryptionKey });
  }

  if (options.provider === 'kms') {
    // Prepared interface only — see AUDIT_AND_BUILD_PLAN.md §7 and
    // MILESTONE_1_FOUNDATION.md "known limitations". A real implementation
    // must satisfy CredentialEncryptionProvider and requires no other
    // application-code changes to adopt. Deliberately left unimplemented —
    // "env-key" is the supported production option today.
    throw new Error(
      'CREDENTIAL_ENCRYPTION_PROVIDER=kms has no implementation yet. ' +
        'Implement CredentialEncryptionProvider against your KMS before selecting it, ' +
        'or use "env-key" for production today.',
    );
  }

  throw new Error(`Unknown CREDENTIAL_ENCRYPTION_PROVIDER: "${options.provider}"`);
}
