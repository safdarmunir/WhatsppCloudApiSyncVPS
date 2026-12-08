import * as React from 'react';
import { Text, View } from 'react-native';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AuthProvider, useAuth } from '../src/auth/auth-context';

export function createTestQueryClient(): QueryClient {
  return new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
}

export function AuthProbe() {
  const auth = useAuth();
  return (
    <View>
      <Text testID="status">{auth.status}</Text>
      <Text testID="user-email">{auth.user?.email ?? ''}</Text>
      <Text testID="tenant-name">{auth.tenant?.companyName ?? ''}</Text>
      <Text testID="workspace-count">{auth.workspaces.length}</Text>
    </View>
  );
}

export function renderWithAuth(children: React.ReactNode = <AuthProbe />) {
  const queryClient = createTestQueryClient();
  return (
    <QueryClientProvider client={queryClient}>
      <AuthProvider>{children}</AuthProvider>
    </QueryClientProvider>
  );
}
