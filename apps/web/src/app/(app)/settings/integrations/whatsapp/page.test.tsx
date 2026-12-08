import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import type { EmbeddedSignupAvailability, TenantContext, WhatsAppConnectionSummary } from '@cloudvision/shared';

const { getCurrentSessionMock, serverApiFetchMock, requireApprovedMock } = vi.hoisted(() => ({
  getCurrentSessionMock: vi.fn(),
  serverApiFetchMock: vi.fn(),
  requireApprovedMock: vi.fn(async () => ({})),
}));
vi.mock('@/lib/server-api', () => ({
  getCurrentSession: getCurrentSessionMock,
  requireApproved: requireApprovedMock,
  serverApiFetch: serverApiFetchMock,
}));
// ConnectWithMetaCard calls useRouter() unconditionally (before its
// connection-aware early return) — same mock connect-with-meta-card.test.tsx
// already uses for the same reason.
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn() }),
}));

// Imported after the mocks above — vitest hoists vi.mock calls to the top
// of the module regardless of source order (see onboarding/page.test.tsx
// for the same established pattern).
import WhatsAppIntegrationPage from './page';

function tenant(role: TenantContext['role']): TenantContext {
  return { organizationId: 'org-1', companyId: 'company-1', organizationName: 'Org', companyName: 'Company', role };
}

const EXISTING_CONNECTION: WhatsAppConnectionSummary = {
  id: 'connection-1',
  connectionMethod: 'MANUAL',
  status: 'VERIFYING',
  metaBusinessId: null,
  wabaId: 'waba999888777001',
  phoneNumberId: '999888777001122',
  displayPhoneNumber: '+1 555-0100',
  verifiedDisplayName: null,
  qualityRating: null,
  hasAccessToken: true,
  maskedAccessTokenHint: '••••••••ABCD',
  tokenExpiresAt: null,
  webhookSubscriptionStatus: 'PENDING',
  lastMetaApiSuccessAt: null,
  lastWebhookAt: null,
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
};

const AVAILABLE: EmbeddedSignupAvailability = {
  available: true,
  appId: 'app-id',
  configId: 'config-id',
  graphApiVersion: 'v21.0',
};

function mockConnectionAndAvailability(connection: WhatsAppConnectionSummary | null, availability: EmbeddedSignupAvailability) {
  serverApiFetchMock.mockImplementation(async (path: string) => {
    if (path === '/whatsapp/connection') {
      return { ok: true, json: async () => ({ connection }) } as Response;
    }
    if (path === '/whatsapp/connection/embedded-signup') {
      return { ok: true, json: async () => availability } as Response;
    }
    return { ok: true, json: async () => ({}) } as Response;
  });
}

describe('WhatsAppIntegrationPage — visibility by role/connection state', () => {
  afterEach(() => {
    getCurrentSessionMock.mockReset();
    serverApiFetchMock.mockReset();
  });

  it('admin + existing connection: connection status is visible and admin management UI remains available', async () => {
    getCurrentSessionMock.mockResolvedValue({ user: { id: 'u1', email: 'admin@example.com' }, tenant: tenant('COMPANY_ADMIN') });
    mockConnectionAndAvailability(EXISTING_CONNECTION, AVAILABLE);

    render(await WhatsAppIntegrationPage());

    expect(screen.getByText('WhatsApp Connected')).toBeInTheDocument();
    expect(screen.getByText(/Manual Connection/)).toBeInTheDocument();
  });

  it('team member + existing connection: read-only status is visible; Connect with Meta and manual configuration controls are absent', async () => {
    getCurrentSessionMock.mockResolvedValue({ user: { id: 'u2', email: 'agent@example.com' }, tenant: tenant('AGENT') });
    mockConnectionAndAvailability(EXISTING_CONNECTION, AVAILABLE);

    render(await WhatsAppIntegrationPage());

    expect(screen.getByText('WhatsApp Connection')).toBeInTheDocument();
    expect(screen.getByText('+1 555-0100')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /connect with meta/i })).not.toBeInTheDocument();
    expect(screen.queryByText(/manual connection/i)).not.toBeInTheDocument();
  });

  it('team member + no connection: exact "WhatsApp is not connected" message, no setup controls', async () => {
    getCurrentSessionMock.mockResolvedValue({ user: { id: 'u2', email: 'agent@example.com' }, tenant: tenant('AGENT') });
    mockConnectionAndAvailability(null, AVAILABLE);

    render(await WhatsAppIntegrationPage());

    expect(screen.getByText('WhatsApp is not connected for this workspace.')).toBeInTheDocument();
    expect(screen.getByText('Ask your workspace administrator to connect it.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /connect with meta/i })).not.toBeInTheDocument();
    expect(screen.queryByText(/manual connection/i)).not.toBeInTheDocument();
  });

  it('admin + no connection: existing Connect with Meta + Manual Connection behavior remains available', async () => {
    getCurrentSessionMock.mockResolvedValue({ user: { id: 'u1', email: 'admin@example.com' }, tenant: tenant('COMPANY_ADMIN') });
    mockConnectionAndAvailability(null, AVAILABLE);

    render(await WhatsAppIntegrationPage());

    expect(screen.getByRole('button', { name: /connect with meta/i })).toBeEnabled();
    expect(screen.getByText(/Manual Connection/)).toBeInTheDocument();
  });
});
