import * as React from 'react';
import { render, waitFor } from '@testing-library/react-native';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

jest.mock('expo-router', () => ({
  router: { push: jest.fn() },
  useFocusEffect: jest.fn(),
}));

jest.mock('expo-web-browser', () => ({ openBrowserAsync: jest.fn() }));

jest.mock('../../src/api/endpoints', () => ({
  contactsApi: { listContacts: jest.fn() },
}));

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { contactsApi } = require('../../src/api/endpoints');

import ContactsScreen from '../../app/(app)/(tabs)/contacts/index';

async function renderWithQuery(ui: React.ReactElement) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return await render(<QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>);
}

describe('Contacts list load', () => {
  it('loads the first page with no search term on mount', async () => {
    contactsApi.listContacts.mockResolvedValue({ contacts: [], total: 0, page: 1, pageSize: 20 });
    await renderWithQuery(<ContactsScreen />);
    await waitFor(() => expect(contactsApi.listContacts).toHaveBeenCalledWith({ search: '', page: 1, pageSize: 20 }));
  });
});
