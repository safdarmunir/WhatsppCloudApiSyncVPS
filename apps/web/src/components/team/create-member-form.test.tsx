import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { TeamMemberSummary, WorkspaceSummary } from '@cloudvision/shared';
import { CreateMemberForm } from './create-member-form';

const pushMock = vi.fn();
const refreshMock = vi.fn();
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: pushMock, replace: vi.fn(), refresh: refreshMock }),
}));

const WORKSPACE_A: WorkspaceSummary = {
  organizationId: 'org-1',
  organizationName: 'Org One',
  companyId: 'company-1',
  companyName: 'Company One',
  role: 'COMPANY_ADMIN',
};
const WORKSPACE_B: WorkspaceSummary = {
  organizationId: 'org-1',
  organizationName: 'Org One',
  companyId: 'company-2',
  companyName: 'Company Two',
  role: 'COMPANY_ADMIN',
};

function renderForm(workspaces: WorkspaceSummary[] = [WORKSPACE_A, WORKSPACE_B]) {
  return render(<CreateMemberForm workspaces={workspaces} currentCompanyId="company-1" />);
}

describe('CreateMemberForm', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    pushMock.mockClear();
    refreshMock.mockClear();
  });

  it('pre-selects the current workspace and disables submit until the required fields are filled', async () => {
    vi.stubGlobal('fetch', vi.fn());
    renderForm();

    const submit = screen.getByRole('button', { name: 'Create Member' });
    expect(submit).toBeDisabled();

    const companyOneCheckbox = screen.getByLabelText('Company One') as HTMLInputElement;
    expect(companyOneCheckbox.checked).toBe(true);
  });

  it('requires full name, email, and an 8+ character password before submit is enabled', async () => {
    vi.stubGlobal('fetch', vi.fn());
    const user = userEvent.setup();
    renderForm();

    await user.type(screen.getByLabelText('Full Name'), 'New Member');
    expect(screen.getByRole('button', { name: 'Create Member' })).toBeDisabled();

    await user.type(screen.getByLabelText('Email'), 'new@example.com');
    expect(screen.getByRole('button', { name: 'Create Member' })).toBeDisabled();

    await user.type(screen.getByLabelText('Password'), 'short');
    expect(screen.getByRole('button', { name: 'Create Member' })).toBeDisabled();

    await user.type(screen.getByLabelText('Password'), 'longer-password');
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Create Member' })).toBeEnabled();
    });
  });

  it('requires at least one workspace to be selected', async () => {
    vi.stubGlobal('fetch', vi.fn());
    const user = userEvent.setup();
    renderForm();

    await user.type(screen.getByLabelText('Full Name'), 'New Member');
    await user.type(screen.getByLabelText('Email'), 'new@example.com');
    await user.type(screen.getByLabelText('Password'), 'longer-password');
    await user.click(screen.getByLabelText('Company One')); // deselect the only selected workspace

    expect(screen.getByText('Select at least one workspace.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Create Member' })).toBeDisabled();
  });

  it('combines the selected country code with the local number into one E.164 phone', async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({ member: { userId: 'new-user' } as TeamMemberSummary }),
    })) as unknown as typeof fetch;
    vi.stubGlobal('fetch', fetchMock);
    const user = userEvent.setup();
    renderForm();

    await user.type(screen.getByLabelText('Full Name'), 'New Member');
    await user.type(screen.getByLabelText('Email'), 'new@example.com');
    await user.type(screen.getByLabelText('Password'), 'longer-password');
    await user.selectOptions(screen.getByLabelText('Country code'), '+1');
    await user.type(screen.getByPlaceholderText('3001234567'), '5551234567');
    await user.click(screen.getByRole('button', { name: 'Create Member' }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const [, init] = (fetchMock as ReturnType<typeof vi.fn>).mock.calls[0]!;
    const body = JSON.parse((init as RequestInit).body as string);
    expect(body.phone).toBe('+15551234567');
    expect(body.workspaceIds).toEqual(['company-1']);
  });

  it('submits successfully and navigates back to /team', async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({ member: { userId: 'new-user' } as TeamMemberSummary }),
    })) as unknown as typeof fetch;
    vi.stubGlobal('fetch', fetchMock);
    const user = userEvent.setup();
    renderForm();

    await user.type(screen.getByLabelText('Full Name'), 'New Member');
    await user.type(screen.getByLabelText('Email'), 'new@example.com');
    await user.type(screen.getByLabelText('Password'), 'longer-password');
    await user.click(screen.getByRole('button', { name: 'Create Member' }));

    await waitFor(() => {
      expect(pushMock).toHaveBeenCalledWith('/team');
    });
  });

  it('shows a clean error message on failure instead of navigating away', async () => {
    const fetchMock = vi.fn(async () => ({
      ok: false,
      json: async () => ({ message: 'A user with this email already exists.' }),
    })) as unknown as typeof fetch;
    vi.stubGlobal('fetch', fetchMock);
    const user = userEvent.setup();
    renderForm();

    await user.type(screen.getByLabelText('Full Name'), 'New Member');
    await user.type(screen.getByLabelText('Email'), 'new@example.com');
    await user.type(screen.getByLabelText('Password'), 'longer-password');
    await user.click(screen.getByRole('button', { name: 'Create Member' }));

    await waitFor(() => {
      expect(screen.getByText('A user with this email already exists.')).toBeInTheDocument();
    });
    expect(pushMock).not.toHaveBeenCalled();
  });
});
