import { createHash, randomBytes } from 'node:crypto';

/**
 * Opaque bearer value placed in the session cookie. Only its SHA-256 hash is
 * ever persisted — the raw value is never stored, logged, or recoverable
 * from the database, mirroring the API-key hashing pattern the audit
 * approved reusing from the WACRM reference (see AUDIT_AND_BUILD_PLAN.md
 * §2.2 "API keys").
 */
export function generateSessionToken(): string {
  return randomBytes(32).toString('base64url');
}

export function hashSessionToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}
