import { render, screen, waitFor } from '@testing-library/react-native';
import * as SecureStore from 'expo-secure-store';
import { resetApiClientForTests } from '../../src/api/client';
import { renderWithAuth } from '../../test-utils/auth-harness';

const SESSION_KEY = 'cloudvision.session.v1';

jest.mock('../../src/api/endpoints', () => ({
  authApi: { me: jest.fn(), login: jest.fn(), logout: jest.fn() },
  workspacesApi: { listWorkspaces: jest.fn(), selectWorkspace: jest.fn() },
}));

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { authApi, workspacesApi } = require('../../src/api/endpoints');

describe('session restoration on launch', () => {
  beforeEach(async () => {
    resetApiClientForTests();
    jest.clearAllMocks();
    await SecureStore.deleteItemAsync(SESSION_KEY);
  });

  it('goes straight to signedOut when nothing is stored', async () => {
    await render(renderWithAuth());
    await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent('signedOut'));
    expect(authApi.me).not.toHaveBeenCalled();
  });

  it('clears a locally-expired stored session without calling the server', async () => {
    await SecureStore.setItemAsync(
      SESSION_KEY,
      JSON.stringify({ token: 't', userId: 'u1', expiresAt: new Date(Date.now() - 1000).toISOString() }),
    );

    await render(renderWithAuth());
    await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent('signedOut'));
    expect(authApi.me).not.toHaveBeenCalled();
    expect(await SecureStore.getItemAsync(SESSION_KEY)).toBeNull();
  });

  it('restores the session and lands on ready when /auth/me returns a tenant', async () => {
    await SecureStore.setItemAsync(
      SESSION_KEY,
      JSON.stringify({ token: 't', userId: 'u1', expiresAt: new Date(Date.now() + 60_000).toISOString() }),
    );
    authApi.me.mockResolvedValue({
      user: { id: 'u1', email: 'a@example.com', displayName: 'A', isPlatformAdministrator: false, platformRole: 'USER' },
      tenant: { organizationId: 'o1', companyId: 'c1', organizationName: 'Org', companyName: 'Co', role: 'AGENT' },
    });

    await render(renderWithAuth());
    await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent('ready'));
    expect(screen.getByTestId('user-email')).toHaveTextContent('a@example.com');
    expect(screen.getByTestId('tenant-name')).toHaveTextContent('Co');
  });

  it('falls back to signedOut and clears storage when the server rejects the stored token', async () => {
    await SecureStore.setItemAsync(
      SESSION_KEY,
      JSON.stringify({ token: 'revoked', userId: 'u1', expiresAt: new Date(Date.now() + 60_000).toISOString() }),
    );
    authApi.me.mockRejectedValue(new Error('Session expired or invalid.'));

    await render(renderWithAuth());
    await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent('signedOut'));
    expect(await SecureStore.getItemAsync(SESSION_KEY)).toBeNull();
  });

  it('auto-selects the workspace and reaches ready when the user has exactly one', async () => {
    await SecureStore.setItemAsync(
      SESSION_KEY,
      JSON.stringify({ token: 't', userId: 'u1', expiresAt: new Date(Date.now() + 60_000).toISOString() }),
    );
    authApi.me.mockResolvedValue({
      user: { id: 'u1', email: 'a@example.com', displayName: null, isPlatformAdministrator: false, platformRole: 'USER' },
      tenant: null,
    });
    workspacesApi.listWorkspaces.mockResolvedValue([
      { organizationId: 'o1', organizationName: 'Org', companyId: 'c1', companyName: 'Only Co', role: 'AGENT' },
    ]);
    workspacesApi.selectWorkspace.mockResolvedValue({
      tenant: { organizationId: 'o1', companyId: 'c1', organizationName: 'Org', companyName: 'Only Co', role: 'AGENT' },
    });

    await render(renderWithAuth());
    await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent('ready'));
    expect(workspacesApi.selectWorkspace).toHaveBeenCalledWith('o1', 'c1');
    expect(screen.getByTestId('tenant-name')).toHaveTextContent('Only Co');
  });

  it('requires an explicit pick (needsWorkspace) when the user has more than one workspace', async () => {
    await SecureStore.setItemAsync(
      SESSION_KEY,
      JSON.stringify({ token: 't', userId: 'u1', expiresAt: new Date(Date.now() + 60_000).toISOString() }),
    );
    authApi.me.mockResolvedValue({
      user: { id: 'u1', email: 'a@example.com', displayName: null, isPlatformAdministrator: false, platformRole: 'USER' },
      tenant: null,
    });
    workspacesApi.listWorkspaces.mockResolvedValue([
      { organizationId: 'o1', organizationName: 'Org 1', companyId: 'c1', companyName: 'Co 1', role: 'AGENT' },
      { organizationId: 'o2', organizationName: 'Org 2', companyId: 'c2', companyName: 'Co 2', role: 'VIEWER' },
    ]);

    await render(renderWithAuth());
    await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent('needsWorkspace'));
    expect(screen.getByTestId('workspace-count')).toHaveTextContent('2');
    expect(workspacesApi.selectWorkspace).not.toHaveBeenCalled();
  });
});
