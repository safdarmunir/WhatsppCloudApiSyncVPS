import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), replace: vi.fn() }),
}));

describe('EmailVerificationStep — production safety', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('never shows the dev-only verify button when NODE_ENV=production', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.resetModules();
    const { EmailVerificationStep } = await import('./email-verification-step');

    render(<EmailVerificationStep email="customer@example.com" />);

    expect(screen.queryByText(/dev only/i)).not.toBeInTheDocument();
    expect(screen.getByText(/finishing verification/i)).toBeInTheDocument();
  });

  it('shows the dev-only verify button outside production', async () => {
    vi.stubEnv('NODE_ENV', 'development');
    vi.resetModules();
    const { EmailVerificationStep } = await import('./email-verification-step');

    render(<EmailVerificationStep email="customer@example.com" />);

    expect(screen.getByText(/dev only/i)).toBeInTheDocument();
  });
});
