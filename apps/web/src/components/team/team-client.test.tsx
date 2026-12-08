import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { TeamMemberSummary, TeamStatsSummary, WorkspaceSummary } from '@cloudvision/shared';
import { TeamClient } from './team-client';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));

const WORKSPACE: WorkspaceSummary = {
  organizationId: 'org-1',
  organizationName: 'Org One',
  companyId: 'company-1',
  companyName: 'Company One',
  role: 'COMPANY_ADMIN',
};

const OWNER: TeamMemberSummary = {
  userId: 'user-owner',
  email: 'owner@example.com',
  displayName: 'Owner Person',
  phone: null,
  role: 'COMPANY_ADMIN',
  status: 'ACTIVE',
  joinedAt: new Date().toISOString(),
  workspaces: [{ companyId: 'company-1', companyName: 'Company One' }],
};

const AGENT: TeamMemberSummary = {
  userId: 'user-agent',
  email: 'agent@example.com',
  displayName: 'Agent Person',
  phone: '+15551234567',
  role: 'AGENT',
  status: 'ACTIVE',
  joinedAt: new Date().toISOString(),
  workspaces: [{ companyId: 'company-1', companyName: 'Company One' }],
};

const SUSPENDED: TeamMemberSummary = {
  ...AGENT,
  userId: 'user-suspended',
  email: 'suspended@example.com',
  displayName: 'Suspended Person',
  status: 'SUSPENDED',
};

const STATS: TeamStatsSummary = { totalMembers: 2, last30DaysMembers: 1, totalWorkspaces: 1 };

function mockFetch(
  overrides: {
    onCall?: (url: string, init?: RequestInit) => Response | undefined;
    initialMembers?: TeamMemberSummary[];
  } = {},
) {
  let members = overrides.initialMembers ?? [OWNER, AGENT];
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();
    const custom = overrides.onCall?.(url, init);
    if (custom) return custom;

    if (url.includes('/team/stats')) {
      return { ok: true, json: async () => STATS } as Response;
    }
    if (url.includes('/suspend')) {
      members = members.map((m) => (url.includes(m.userId) ? { ...m, status: 'SUSPENDED' } : m));
      const target = members.find((m) => url.includes(m.userId))!;
      return { ok: true, json: async () => ({ member: target }) } as Response;
    }
    if (url.includes('/reactivate')) {
      members = members.map((m) => (url.includes(m.userId) ? { ...m, status: 'ACTIVE' } : m));
      const target = members.find((m) => url.includes(m.userId))!;
      return { ok: true, json: async () => ({ member: target }) } as Response;
    }
    if (url.includes('/workspaces/') && init?.method === 'DELETE') {
      return { ok: true, json: async () => ({ removed: true }) } as Response;
    }
    if (url.match(/\/team\/members\/[^/]+$/) && init?.method === 'PATCH') {
      const body = JSON.parse(init.body as string) as Partial<TeamMemberSummary>;
      const target = members.find((m) => url.includes(m.userId))!;
      const updated = { ...target, ...body };
      members = members.map((m) => (m.userId === target.userId ? updated : m));
      return { ok: true, json: async () => ({ member: updated }) } as Response;
    }
    if (url.includes('/team/members')) {
      return { ok: true, json: async () => ({ members }) } as Response;
    }
    return { ok: true, json: async () => ({}) } as Response;
  });
}

describe('TeamClient', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function renderTeam(props: Partial<React.ComponentProps<typeof TeamClient>> = {}) {
    return render(
      <TeamClient
        initialMembers={[OWNER, AGENT]}
        initialStats={STATS}
        workspaces={[WORKSPACE]}
        currentUserId={OWNER.userId}
        currentCompanyId="company-1"
        canManage
        {...props}
      />,
    );
  }

  it('renders the three stat tiles with real numbers', () => {
    vi.stubGlobal('fetch', mockFetch());
    renderTeam();
    expect(screen.getByText('Total Members')).toBeInTheDocument();
    expect(screen.getByText('2')).toBeInTheDocument();
    expect(screen.getByText('Last 30d Team Members')).toBeInTheDocument();
    expect(screen.getByText('Total Workspaces')).toBeInTheDocument();
  });

  it('renders the member table with ID, User, Workspaces, and Status columns', () => {
    vi.stubGlobal('fetch', mockFetch());
    renderTeam();
    expect(screen.getByText('Owner Person')).toBeInTheDocument();
    expect(screen.getByText('owner@example.com')).toBeInTheDocument();
    expect(screen.getByText('Agent Person')).toBeInTheDocument();
    expect(screen.getAllByText('Company One').length).toBeGreaterThan(0);
    expect(screen.getAllByText('ACTIVE').length).toBe(2);
  });

  it('shows an empty state with no Actions column when canManage is false', () => {
    vi.stubGlobal('fetch', mockFetch());
    renderTeam({ canManage: false });
    expect(screen.queryByText('Create Member')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Member actions')).not.toBeInTheDocument();
  });

  it('shows an empty state when there are no members', () => {
    vi.stubGlobal('fetch', mockFetch());
    renderTeam({ initialMembers: [] });
    expect(screen.getByText('No team members yet')).toBeInTheDocument();
  });

  it('suspends an active member and reflects SUSPENDED after refresh', async () => {
    vi.stubGlobal('fetch', mockFetch());
    const user = userEvent.setup();
    renderTeam();

    const agentRow = screen.getByText('Agent Person').closest('tr')!;
    await user.click(within(agentRow).getByLabelText('Member actions'));
    await user.click(screen.getByText('Suspend'));

    await waitFor(() => {
      const row = screen.getByText('Agent Person').closest('tr')!;
      expect(within(row).getByText('SUSPENDED')).toBeInTheDocument();
    });
  });

  it('reactivates a suspended member', async () => {
    vi.stubGlobal('fetch', mockFetch({ initialMembers: [OWNER, SUSPENDED] }));
    const user = userEvent.setup();
    renderTeam({ initialMembers: [OWNER, SUSPENDED] });

    const row = screen.getByText('Suspended Person').closest('tr')!;
    await user.click(within(row).getByLabelText('Member actions'));
    await user.click(screen.getByText('Reactivate'));

    await waitFor(() => {
      const updatedRow = screen.getByText('Suspended Person').closest('tr')!;
      expect(within(updatedRow).getByText('ACTIVE')).toBeInTheDocument();
    });
  });

  it('disables Suspend and Remove for the current user\'s own row', async () => {
    vi.stubGlobal('fetch', mockFetch());
    const user = userEvent.setup();
    renderTeam();

    const ownRow = screen.getByText('Owner Person').closest('tr')!;
    await user.click(within(ownRow).getByLabelText('Member actions'));
    expect(screen.getByText('Suspend').closest('button')).toBeDisabled();
    expect(screen.getByText('Remove from this workspace').closest('button')).toBeDisabled();
  });

  it('opens a confirmation dialog before removing a member from the workspace, and removes on confirm', async () => {
    vi.stubGlobal('fetch', mockFetch());
    const user = userEvent.setup();
    renderTeam();

    const row = screen.getByText('Agent Person').closest('tr')!;
    await user.click(within(row).getByLabelText('Member actions'));
    await user.click(screen.getByText('Remove from this workspace'));

    expect(screen.getByText('Remove from this workspace?')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Remove from workspace' }));

    await waitFor(() => {
      expect(screen.queryByText('Remove from this workspace?')).not.toBeInTheDocument();
    });
  });

  it('opens the edit dialog and saves role/name/phone changes', async () => {
    vi.stubGlobal('fetch', mockFetch());
    const user = userEvent.setup();
    renderTeam();

    const row = screen.getByText('Agent Person').closest('tr')!;
    await user.click(within(row).getByLabelText('Member actions'));
    await user.click(screen.getByText('Edit member'));

    expect(screen.getByText('Edit Agent Person')).toBeInTheDocument();
    const nameInput = screen.getByLabelText('Full name') as HTMLInputElement;
    await user.clear(nameInput);
    await user.type(nameInput, 'Renamed Agent');
    await user.click(screen.getByRole('button', { name: 'Save changes' }));

    await waitFor(() => {
      expect(screen.queryByText('Edit Agent Person')).not.toBeInTheDocument();
    });
  });
});
