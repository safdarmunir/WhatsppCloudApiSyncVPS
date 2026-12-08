import { describe, expect, it } from 'vitest';
import { highestRole, isMembershipRole, roleAtLeast } from './roles';

describe('roleAtLeast', () => {
  it('allows an equal role', () => {
    expect(roleAtLeast('COMPANY_ADMIN', 'COMPANY_ADMIN')).toBe(true);
  });

  it('allows a higher-ranked role', () => {
    expect(roleAtLeast('ORGANIZATION_OWNER', 'COMPANY_ADMIN')).toBe(true);
    expect(roleAtLeast('PLATFORM_OWNER', 'COMPANY_ADMIN')).toBe(true);
  });

  it('rejects a lower-ranked role', () => {
    expect(roleAtLeast('VIEWER', 'COMPANY_ADMIN')).toBe(false);
    expect(roleAtLeast('AGENT', 'MANAGER')).toBe(false);
  });

  it('rejects a null/undefined role', () => {
    expect(roleAtLeast(null, 'VIEWER')).toBe(false);
    expect(roleAtLeast(undefined, 'VIEWER')).toBe(false);
  });
});

describe('highestRole', () => {
  it('returns the highest-ranked role among candidates', () => {
    expect(highestRole(['VIEWER', 'COMPANY_ADMIN', 'AGENT'])).toBe('COMPANY_ADMIN');
  });

  it('ignores null/undefined entries', () => {
    expect(highestRole([null, undefined, 'MANAGER'])).toBe('MANAGER');
  });

  it('returns null when no valid role is present', () => {
    expect(highestRole([null, undefined])).toBeNull();
  });
});

describe('isMembershipRole', () => {
  it('accepts known roles', () => {
    expect(isMembershipRole('PLATFORM_OWNER')).toBe(true);
    expect(isMembershipRole('VIEWER')).toBe(true);
  });

  it('rejects unknown strings', () => {
    expect(isMembershipRole('SUPERADMIN')).toBe(false);
    expect(isMembershipRole('')).toBe(false);
  });
});
