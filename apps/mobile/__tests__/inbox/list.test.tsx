import * as React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

jest.mock('expo-router', () => ({
  router: { push: jest.fn() },
  useFocusEffect: jest.fn(),
}));

jest.mock('../../src/api/endpoints', () => ({
  inboxApi: { listConversations: jest.fn() },
}));

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { inboxApi } = require('../../src/api/endpoints');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { router } = require('expo-router');

import InboxListScreen from '../../app/(app)/(tabs)/inbox/index';

async function renderWithQuery(ui: React.ReactElement) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return await render(<QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>);
}

describe('Inbox conversation list', () => {
  beforeEach(() => jest.clearAllMocks());

  it('renders conversations from GET /inbox/conversations', async () => {
    inboxApi.listConversations.mockResolvedValue({
      conversations: [
        {
          id: 'conv-1',
          contactId: 'c1',
          contactWaId: '+15551230001',
          contactDisplayName: 'Ada Lovelace',
          status: 'OPEN',
          unreadCount: 2,
          lastInboundAt: new Date().toISOString(),
          lastMessageAt: new Date().toISOString(),
          customerServiceWindowOpen: true,
          archivedAt: null,
          createdAt: new Date().toISOString(),
        },
      ],
    });

    await renderWithQuery(<InboxListScreen />);

    await waitFor(() => expect(screen.getByTestId('conversation-conv-1')).toBeTruthy());
    expect(screen.getByText('Ada Lovelace')).toBeTruthy();
    expect(screen.getByText('2')).toBeTruthy();
  });

  it('shows an empty state when there are no conversations', async () => {
    inboxApi.listConversations.mockResolvedValue({ conversations: [] });
    await renderWithQuery(<InboxListScreen />);
    await waitFor(() => expect(screen.getByTestId('empty-state')).toBeTruthy());
  });

  it('navigates to the conversation detail route on tap', async () => {
    inboxApi.listConversations.mockResolvedValue({
      conversations: [
        {
          id: 'conv-2',
          contactId: 'c2',
          contactWaId: '+15551230002',
          contactDisplayName: null,
          status: 'OPEN',
          unreadCount: 0,
          lastInboundAt: null,
          lastMessageAt: null,
          customerServiceWindowOpen: false,
          archivedAt: null,
          createdAt: new Date().toISOString(),
        },
      ],
    });

    await renderWithQuery(<InboxListScreen />);
    await waitFor(() => expect(screen.getByTestId('conversation-conv-2')).toBeTruthy());
    fireEvent.press(screen.getByTestId('conversation-conv-2'));
    expect(router.push).toHaveBeenCalledWith('/(app)/(tabs)/inbox/conv-2');
  });
});
