import { afterEach, describe, expect, it, vi } from 'vitest';
import type { OnboardingStatus, TenantContext } from '@cloudvision/shared';

vi.mock('next/headers', () => ({
  cookies: vi.fn(async () => ({ toString: (): string => 'cv_session=test-session' })),
}));

// vi.mock factories are hoisted above all other module code, so the mock
// they reference must be declared via vi.hoisted() rather than a plain
// top-level const (which would still be in its temporal dead zone at the
// point the hoisted factory runs).
const { redirectMock } = vi.hoisted(() => ({
  redirectMock: vi.fn((path: string) => {
    // Mirrors Next.js's real redirect(), which also works by throwing —
    // lets tests assert "did/did not redirect, and to where" without a
    // full App Router runtime.
    throw new Error(`REDIRECT:${path}`);
  }),
}));
vi.mock('next/navigation', () => ({ redirect: redirectMock }));

import { getCurrentSession, requireApproved } from './server-api';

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

/** Routes /onboarding/status and /auth/me differently, matching serverApiFetch's real call sites. */
function mockFetch(onboardingStatus: OnboardingStatus, session: { user: { id: string }; tenant: TenantContext | null } | null) {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input.toString();
    if (url.includes('/onboarding/status')) {
      return { ok: true, json: async () => onboardingStatus } as Response;
    }
    if (url.includes('/auth/me')) {
      return session
        ? ({ ok: true, json: async () => session } as Response)
        : ({ ok: false, json: async () => ({ message: 'Unauthorized' }) } as Response);
    }
    return { ok: true, json: async () => ({}) } as Response;
  });
}

describe('requireApproved — PLAN_SELECTION team-member carve-out', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    redirectMock.mockClear();
  });

  it('1. team member (no BILLING_MANAGE) + PLAN_SELECTION → allowed through, no redirect', async () => {
    vi.stubGlobal(
      'fetch',
      mockFetch(status({ currentStep: 'PLAN_SELECTION' }), { user: { id: 'u1' }, tenant: tenant('AGENT') }),
    );

    const result = await requireApproved();

    expect(redirectMock).not.toHaveBeenCalled();
    expect(result.currentStep).toBe('PLAN_SELECTION');
  });

  it('2. billing manager (COMPANY_ADMIN, has BILLING_MANAGE) + PLAN_SELECTION → redirected to the dashboard hub', async () => {
    vi.stubGlobal(
      'fetch',
      mockFetch(status({ currentStep: 'PLAN_SELECTION' }), { user: { id: 'u1' }, tenant: tenant('COMPANY_ADMIN') }),
    );

    await expect(requireApproved()).rejects.toThrow('REDIRECT:/dashboard');
    expect(redirectMock).toHaveBeenCalledWith('/dashboard');
  });

  it('an ORGANIZATION_OWNER (also billing-authorized) + PLAN_SELECTION → redirected to the dashboard hub', async () => {
    vi.stubGlobal(
      'fetch',
      mockFetch(status({ currentStep: 'PLAN_SELECTION' }), { user: { id: 'u1' }, tenant: tenant('ORGANIZATION_OWNER') }),
    );

    await expect(requireApproved()).rejects.toThrow('REDIRECT:/dashboard');
  });

  it('3. team member + PENDING_APPROVAL → still blocked (redirect unchanged by this fix)', async () => {
    vi.stubGlobal(
      'fetch',
      mockFetch(
        status({ currentStep: 'PENDING_APPROVAL', subscriptionStatus: 'PENDING_APPROVAL' }),
        { user: { id: 'u1' }, tenant: tenant('AGENT') },
      ),
    );

    await expect(requireApproved()).rejects.toThrow('REDIRECT:/dashboard');
  });

  it('4. team member + REJECTED subscription (still surfaces as PENDING_APPROVAL step) → still blocked', async () => {
    vi.stubGlobal(
      'fetch',
      mockFetch(
        status({
          currentStep: 'PENDING_APPROVAL',
          subscriptionStatus: 'REJECTED',
          rejectionReason: 'Business details could not be verified.',
        }),
        { user: { id: 'u1' }, tenant: tenant('AGENT') },
      ),
    );

    await expect(requireApproved()).rejects.toThrow('REDIRECT:/dashboard');
  });

  it('5. a SUSPENDED CompanyMembership never resolves a tenant — requireApproved never grants a PLAN_SELECTION bypass for one', async () => {
    // resolveTenantContext (backend, unchanged by this fix) already refuses
    // to resolve a tenant for a SUSPENDED membership, so the session this
    // function ever sees for such a user has tenant: null — exactly what
    // GET /onboarding/status itself falls back to (bypassed: true,
    // currentStep: 'COMPLETED') per its own no-tenant branch. There is no
    // workspace for this function to admit them into either way; real
    // access enforcement is resolveTenantContext's job, not this one's.
    vi.stubGlobal(
      'fetch',
      mockFetch(status({ currentStep: 'COMPLETED', bypassed: true }), { user: { id: 'u1' }, tenant: null }),
    );

    const result = await requireApproved();

    expect(redirectMock).not.toHaveBeenCalled();
    const session = await getCurrentSession();
    expect(session?.tenant).toBeNull();
    expect(result.currentStep).toBe('COMPLETED');
  });

  it('6. a non-member likewise never resolves a tenant — same safe no-tenant fallback, no workspace bypass', async () => {
    // POST /workspaces/select already 403s for a non-member before any
    // tenant is ever persisted onto their session (backend, unchanged) —
    // structurally identical to the SUSPENDED case from this function's
    // point of view.
    vi.stubGlobal(
      'fetch',
      mockFetch(status({ currentStep: 'COMPLETED', bypassed: true }), { user: { id: 'u1' }, tenant: null }),
    );

    const result = await requireApproved();

    expect(redirectMock).not.toHaveBeenCalled();
    const session = await getCurrentSession();
    expect(session?.tenant).toBeNull();
    expect(result.currentStep).toBe('COMPLETED');
  });

  it('EMAIL_VERIFICATION and other non-PLAN_SELECTION steps still redirect regardless of role', async () => {
    vi.stubGlobal(
      'fetch',
      mockFetch(status({ currentStep: 'EMAIL_VERIFICATION' }), { user: { id: 'u1' }, tenant: tenant('COMPANY_ADMIN') }),
    );

    await expect(requireApproved()).rejects.toThrow('REDIRECT:/dashboard');
  });

  it('COMPLETED still passes straight through with no redirect (regression)', async () => {
    vi.stubGlobal(
      'fetch',
      mockFetch(status({ currentStep: 'COMPLETED' }), { user: { id: 'u1' }, tenant: tenant('AGENT') }),
    );

    const result = await requireApproved();
    expect(redirectMock).not.toHaveBeenCalled();
    expect(result.currentStep).toBe('COMPLETED');
  });
});
