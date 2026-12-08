import * as React from 'react';
import { Text } from 'react-native';
import { render, screen, waitFor } from '@testing-library/react-native';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import * as SecureStore from 'expo-secure-store';
import { apiRequest, resetApiClientForTests } from '../../src/api/client';
import { AuthProvider, useAuth } from '../../src/auth/auth-context';

const SESSION_KEY = 'cloudvision.session.v1';

jest.mock('../../src/api/endpoints', () => ({
  authApi: { me: jest.fn(), login: jest.fn(), logout: jest.fn() },
  workspacesApi: { listWorkspaces: jest.fn(), selectWorkspace: jest.fn() },
}));

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { authApi } = require('../../src/api/endpoints');

function StatusProbe() {
  const { status } = useAuth();
  return <Text>{status}</Text>;
}

describe('global 401 handling', () => {
  beforeEach(async () => {
    resetApiClientForTests();
    jest.clearAllMocks();
    await SecureStore.deleteItemAsync(SESSION_KEY);
  });

  it('a 401 from any request tears the session down back to signedOut', async () => {
    await SecureStore.setItemAsync(
      SESSION_KEY,
      JSON.stringify({ token: 't', userId: 'u1', expiresAt: new Date(Date.now() + 60_000).toISOString() }),
    );
    authApi.me.mockResolvedValue({
      user: { id: 'u1', email: 'a@example.com', displayName: null, isPlatformAdministrator: false, platformRole: 'USER' },
      tenant: { organizationId: 'o1', companyId: 'c1', organizationName: 'Org', companyName: 'Co', role: 'AGENT' },
    });

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await render(
      <QueryClientProvider client={queryClient}>
        <AuthProvider>
          <StatusProbe />
        </AuthProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => expect(screen.getByText('ready')).toBeTruthy());

    globalThis.fetch = jest.fn().mockResolvedValue({
      status: 401,
      ok: false,
      text: async () => JSON.stringify({ message: 'Session expired or invalid.' }),
    });

    await expect(apiRequest('/inbox/conversations')).rejects.toBeTruthy();

    await waitFor(() => expect(screen.getByText('signedOut')).toBeTruthy());
    expect(await SecureStore.getItemAsync(SESSION_KEY)).toBeNull();
  });
});
