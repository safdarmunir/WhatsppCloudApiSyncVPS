import { afterEach, describe, expect, it, vi } from 'vitest';
import type { OnboardingStatus, TenantContext } from '@cloudvision/shared';

const { redirectMock, getCurrentSessionMock, serverApiFetchMock, getPlansMock } = vi.hoisted(() => ({
  redirectMock: vi.fn((path: string) => {
    throw new Error(`REDIRECT:${path}`);
  }),
  getCurrentSessionMock: vi.fn(),
  serverApiFetchMock: vi.fn(),
  getPlansMock: vi.fn(async () => []),
}));
vi.mock('next/navigation', () => ({ redirect: redirectMock }));
vi.mock('@/lib/server-api', () => ({
  getCurrentSession: getCurrentSessionMock,
  serverApiFetch: serverApiFetchMock,
  getPlans: getPlansMock,
}));

// Import after the mocks above — vitest hoists vi.mock calls to the top of
// the module regardless of source order, matching every other test in this
// codebase (see inbox-client.test.tsx's opus-recorder mock).
import OnboardingPage from './page';

function tenant(role: TenantContext['role']): TenantContext {
  return { organizationId: 'org-1', companyId: 'company-1', organizationName: 'Org', companyName: 'Company', role };
}

function status(overrides: Partial<OnboardingStatus> = {}): OnboardingStatus {
  return {
    currentStep: 'PLAN_SELECTION',
    completedAt: null,
    bypassed: false,
    suspended: false,
    emailVerified: true,
    subscriptionStatus: null,
    planCode: null,
    planName: null,
    rejectionReason: null,
    whatsappConnected: false,
    ...overrides,
  };
}

describe('OnboardingPage — direct navigation to /onboarding', () => {
  afterEach(() => {
    redirectMock.mockClear();
    getCurrentSessionMock.mockReset();
    serverApiFetchMock.mockReset();
  });

  it('a team member without BILLING_MANAGE navigating straight to /onboarding during PLAN_SELECTION is sent to /dashboard, never shown Choose Plan', async () => {
    getCurrentSessionMock.mockResolvedValue({ user: { id: 'u1', email: 'agent@example.com' }, tenant: tenant('AGENT') });
    serverApiFetchMock.mockResolvedValue({ json: async () => status({ currentStep: 'PLAN_SELECTION' }) });

    await expect(OnboardingPage()).rejects.toThrow('REDIRECT:/dashboard');
  });

  it('a billing-authorized COMPANY_ADMIN still sees the existing Choose Plan flow (no redirect)', async () => {
    getCurrentSessionMock.mockResolvedValue({
      user: { id: 'u1', email: 'admin@example.com' },
      tenant: tenant('COMPANY_ADMIN'),
    });
    serverApiFetchMock.mockResolvedValue({ json: async () => status({ currentStep: 'PLAN_SELECTION' }) });

    await expect(OnboardingPage()).resolves.toBeTruthy();
    expect(redirectMock).not.toHaveBeenCalled();
  });

  it('a team member on PENDING_APPROVAL still sees the pending-approval screen (not redirected away)', async () => {
    getCurrentSessionMock.mockResolvedValue({ user: { id: 'u1', email: 'agent@example.com' }, tenant: tenant('AGENT') });
    serverApiFetchMock.mockResolvedValue({
      json: async () => status({ currentStep: 'PENDING_APPROVAL', subscriptionStatus: 'PENDING_APPROVAL' }),
    });

    await expect(OnboardingPage()).resolves.toBeTruthy();
    expect(redirectMock).not.toHaveBeenCalled();
  });
});
