import { describe, expect, it } from 'vitest';
import { hasPermission, PERMISSIONS } from './permissions';

describe('hasPermission — WhatsApp manual setup', () => {
  it('denies VIEWER, AGENT, and MANAGER', () => {
    expect(hasPermission('VIEWER', PERMISSIONS.WHATSAPP_MANUAL_SETUP)).toBe(false);
    expect(hasPermission('AGENT', PERMISSIONS.WHATSAPP_MANUAL_SETUP)).toBe(false);
    expect(hasPermission('MANAGER', PERMISSIONS.WHATSAPP_MANUAL_SETUP)).toBe(false);
  });

  it('allows COMPANY_ADMIN, ORGANIZATION_OWNER, and PLATFORM_OWNER', () => {
    expect(hasPermission('COMPANY_ADMIN', PERMISSIONS.WHATSAPP_MANUAL_SETUP)).toBe(true);
    expect(hasPermission('ORGANIZATION_OWNER', PERMISSIONS.WHATSAPP_MANUAL_SETUP)).toBe(true);
    expect(hasPermission('PLATFORM_OWNER', PERMISSIONS.WHATSAPP_MANUAL_SETUP)).toBe(true);
  });

  it('denies a null role', () => {
    expect(hasPermission(null, PERMISSIONS.WHATSAPP_MANUAL_SETUP)).toBe(false);
  });
});

describe('hasPermission — overrides', () => {
  it('an explicit DENY override beats an otherwise-sufficient role', () => {
    expect(
      hasPermission('PLATFORM_OWNER', PERMISSIONS.WHATSAPP_MANUAL_SETUP, [
        { permission: PERMISSIONS.WHATSAPP_MANUAL_SETUP, effect: 'DENY' },
      ]),
    ).toBe(false);
  });

  it('an explicit ALLOW override grants a permission the role would lack', () => {
    expect(
      hasPermission('VIEWER', PERMISSIONS.WHATSAPP_MANUAL_SETUP, [
        { permission: PERMISSIONS.WHATSAPP_MANUAL_SETUP, effect: 'ALLOW' },
      ]),
    ).toBe(true);
  });

  it('an override for a different permission does not leak', () => {
    expect(
      hasPermission('VIEWER', PERMISSIONS.WHATSAPP_MANUAL_SETUP, [
        { permission: PERMISSIONS.TEAM_MANAGE, effect: 'ALLOW' },
      ]),
    ).toBe(false);
  });
});

describe('hasPermission — read-only permissions', () => {
  it('VIEWER can view the connection and the team', () => {
    expect(hasPermission('VIEWER', PERMISSIONS.WHATSAPP_VIEW_CONNECTION)).toBe(true);
    expect(hasPermission('VIEWER', PERMISSIONS.TEAM_VIEW)).toBe(true);
  });
});
