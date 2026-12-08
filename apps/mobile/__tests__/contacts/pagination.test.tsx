import * as React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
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

function contactsPage(page: number, total = 45) {
  return {
    contacts: [
      {
        id: `contact-p${page}`,
        waId: `+1555000${page}`,
        displayName: `Contact Page ${page}`,
        email: null,
        pictureUrl: null,
        companyName: null,
        city: null,
        tags: [],
        notes: null,
        conversationId: null,
        customerServiceWindowOpen: false,
        lastMessageAt: null,
        lastContactedAt: null,
        createdAt: new Date().toISOString(),
      },
    ],
    total,
    page,
    pageSize: 1,
  };
}

describe('Contacts pagination', () => {
  it('requests the next page with an incremented page number on scroll-to-end', async () => {
    contactsApi.listContacts.mockImplementation(({ page }: { page: number }) => Promise.resolve(contactsPage(page)));

    await renderWithQuery(<ContactsScreen />);
    await waitFor(() => expect(screen.getByTestId('contact-contact-p1')).toBeTruthy());

    await act(async () => {
      fireEvent(screen.getByTestId('contacts-list'), 'endReached');
    });

    await waitFor(() =>
      expect(contactsApi.listContacts).toHaveBeenCalledWith({ search: '', page: 2, pageSize: 20 }),
    );
  });
});
