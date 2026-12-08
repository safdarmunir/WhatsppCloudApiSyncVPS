import * as React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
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

describe('Contacts search debounce', () => {
  it('debounces typed search input before calling the API again', async () => {
    contactsApi.listContacts.mockResolvedValue({ contacts: [], total: 0, page: 1, pageSize: 20 });

    await renderWithQuery(<ContactsScreen />);
    await waitFor(() => expect(contactsApi.listContacts).toHaveBeenCalledTimes(1));

    fireEvent.changeText(screen.getByTestId('contacts-search'), 'a');
    fireEvent.changeText(screen.getByTestId('contacts-search'), 'an');
    fireEvent.changeText(screen.getByTestId('contacts-search'), 'ana');

    // Still just the initial mount call — debounce hasn't elapsed yet.
    expect(contactsApi.listContacts).toHaveBeenCalledTimes(1);

    await waitFor(
      () => expect(contactsApi.listContacts).toHaveBeenCalledWith({ search: 'ana', page: 1, pageSize: 20 }),
      { timeout: 2000 },
    );
    // Only one extra call for the settled value, not one per keystroke.
    expect(contactsApi.listContacts).toHaveBeenCalledTimes(2);
  });
});
