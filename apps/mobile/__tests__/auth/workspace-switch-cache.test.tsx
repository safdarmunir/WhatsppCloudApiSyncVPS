import * as React from 'react';
import { Pressable, Text } from 'react-native';
import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import * as SecureStore from 'expo-secure-store';
import { resetApiClientForTests } from '../../src/api/client';
import { AuthProvider, useAuth } from '../../src/auth/auth-context';

const SESSION_KEY = 'cloudvision.session.v1';

jest.mock('../../src/api/endpoints', () => ({
  authApi: { me: jest.fn(), login: jest.fn(), logout: jest.fn() },
  workspacesApi: { listWorkspaces: jest.fn(), selectWorkspace: jest.fn() },
}));

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { authApi, workspacesApi } = require('../../src/api/endpoints');

const dummyQueryFn = jest.fn().mockResolvedValue('leftover-from-previous-tenant');

function DummyQueryProbe() {
  const { data } = useQuery({ queryKey: ['dummy-tenant-scoped-data'], queryFn: dummyQueryFn });
  return <Text testID="dummy-data">{data ?? 'none'}</Text>;
}

function SwitchWorkspaceHarness() {
  const auth = useAuth();
  return (
    <>
      <Text testID="status">{auth.status}</Text>
      <Text testID="tenant-name">{auth.tenant?.companyName ?? ''}</Text>
      <DummyQueryProbe />
      <Pressable testID="switch-button" onPress={() => auth.selectWorkspace('o2', 'c2')}>
        <Text>Switch</Text>
      </Pressable>
    </>
  );
}

describe('switching workspaces clears the query cache', () => {
  beforeEach(async () => {
    resetApiClientForTests();
    jest.clearAllMocks();
    await SecureStore.deleteItemAsync(SESSION_KEY);
  });

  it("removes previously-cached data so no screen can render a stale tenant's data", async () => {
    await SecureStore.setItemAsync(
      SESSION_KEY,
      JSON.stringify({ token: 't', userId: 'u1', expiresAt: new Date(Date.now() + 60_000).toISOString() }),
    );
    authApi.me.mockResolvedValue({
      user: { id: 'u1', email: 'a@example.com', displayName: null, isPlatformAdministrator: false, platformRole: 'USER' },
      tenant: { organizationId: 'o1', companyId: 'c1', organizationName: 'Org 1', companyName: 'Co 1', role: 'AGENT' },
    });
    workspacesApi.selectWorkspace.mockResolvedValue({
      tenant: { organizationId: 'o2', companyId: 'c2', organizationName: 'Org 2', companyName: 'Co 2', role: 'VIEWER' },
    });

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await render(
      <QueryClientProvider client={queryClient}>
        <AuthProvider>
          <SwitchWorkspaceHarness />
        </AuthProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent('ready'));
    await waitFor(() => expect(screen.getByTestId('dummy-data')).toHaveTextContent('leftover-from-previous-tenant'));
    expect(dummyQueryFn).toHaveBeenCalledTimes(1);

    // A query with no active observer — proves queryClient.clear() actually
    // purges cache entries outright, as opposed to just the (separately
    // verified) observed-query refetch behavior below.
    queryClient.setQueryData(['inert-tenant-scoped-data'], 'stale-value-from-org-1');
    expect(queryClient.getQueryData(['inert-tenant-scoped-data'])).toBe('stale-value-from-org-1');

    fireEvent.press(screen.getByTestId('switch-button'));

    await waitFor(() => expect(screen.getByTestId('tenant-name')).toHaveTextContent('Co 2'));
    expect(queryClient.getQueryData(['inert-tenant-scoped-data'])).toBeUndefined();

    // The still-mounted DummyQueryProbe re-fetches fresh data for the new
    // tenant rather than continuing to display org 1's cached value.
    await waitFor(() => expect(dummyQueryFn).toHaveBeenCalledTimes(2));
  });
});
