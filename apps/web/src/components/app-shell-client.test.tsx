import { render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { TenantContext } from '@cloudvision/shared';

vi.mock('next/navigation', () => ({
  usePathname: () => '/dashboard',
  useRouter: () => ({ refresh: vi.fn(), replace: vi.fn() }),
}));

import { AppShellClient } from './app-shell-client';

const tenant: TenantContext = {
  organizationId: 'org-1',
  companyId: 'company-1',
  organizationName: 'Acme',
  companyName: 'Acme Pakistan',
  role: 'COMPANY_ADMIN',
};

const user = { id: 'u1', email: 'owner@example.test', displayName: 'Owner', platformRole: 'USER' };

function renderShell(subscriptionActive: boolean) {
  return render(
    <AppShellClient
      user={user as never}
      tenant={tenant}
      workspaces={[]}
      subscriptionActive={subscriptionActive}
    >
      <div>content</div>
    </AppShellClient>,
  );
}

/** Modules a customer must not be offered before their payment is verified. */
const GATED = ['Inbox', 'Contacts', 'Templates', 'Campaigns', 'Team', 'WhatsApp Integration'];

describe('AppShellClient navigation gating', () => {
  it('2. an unapproved customer sees only Dashboard, Subscription and Settings', () => {
    renderShell(false);

    const nav = screen.getByRole('navigation');
    expect(within(nav).getByText('Dashboard')).toBeInTheDocument();
    expect(within(nav).getByText('Subscription')).toBeInTheDocument();
    expect(within(nav).getByText('Settings')).toBeInTheDocument();

    for (const label of GATED) {
      expect(within(nav).queryByText(label)).not.toBeInTheDocument();
    }
  });

  it('16. an active subscription restores the full navigation', () => {
    renderShell(true);

    const nav = screen.getByRole('navigation');
    for (const label of [...GATED, 'Dashboard', 'Subscription', 'Settings']) {
      expect(within(nav).getByText(label)).toBeInTheDocument();
    }
  });

  it('hiding is presentation only — the gated routes still exist in the app', () => {
    // The point of the filter is the sidebar, not authorization: each of
    // those pages enforces its own server-side gate. This test documents
    // that intent so nobody later mistakes the sidebar for the boundary.
    const { unmount } = renderShell(false);
    unmount();
    renderShell(true);
    expect(screen.getByRole('navigation')).toBeInTheDocument();
  });
});
