import * as React from 'react';
import { FlatList, Keyboard, type KeyboardEventName } from 'react-native';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

jest.mock('expo-router', () => ({
  useLocalSearchParams: () => ({ conversationId: 'conv-1' }),
  useFocusEffect: jest.fn(),
  router: { back: jest.fn(), push: jest.fn() },
  // The screen renders <Stack.Screen options={{ header: ... }} /> to install
  // a custom header — react-navigation never renders that element's own
  // children inline, it just reads `options` to configure the navigator, so
  // a no-op stub is the accurate mock here (and keeps this test focused on
  // message/composer behavior rather than the header).
  Stack: { Screen: () => null },
}));

// KeyboardAvoidingView also registers its own real Keyboard.addListener
// internally, which would make the keyboard-open test below ambiguous about
// which registered listener is "ours", and driving its real handler with a
// synthetic partial event risks side effects (Animated/LayoutAnimation)
// bleeding into later tests. Swapping it for a plain View removes that
// entirely — none of these tests assert anything about its layout behavior.
// Mocking this specific submodule path (rather than the whole 'react-native'
// package, whose barrel file relies on lazy getters that break if eagerly
// spread) leaves every other 'react-native' import in this file untouched.
jest.mock('react-native/Libraries/Components/Keyboard/KeyboardAvoidingView', () => {
  const { View } = jest.requireActual('react-native');
  return { __esModule: true, default: View };
});

jest.mock('../../src/api/endpoints', () => ({
  inboxApi: { listMessages: jest.fn(), sendReply: jest.fn() },
}));

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { inboxApi } = require('../../src/api/endpoints');

import ConversationDetailScreen from '../../app/(app)/(tabs)/inbox/[conversationId]';

// Every unmounted query re-schedules its default 5-minute garbage-collection
// timer (Query#scheduleGc, run again from Query#removeObserver once its last
// observer unsubscribes) — a real, ref'd Node timer that RTL's own
// afterEach(cleanup) never touches, since it only unmounts the React tree,
// not the QueryClient's cache. Left alone, that timer keeps Jest's process
// alive for up to 5 minutes after the test finishes (invisible under the
// default worker pool, which force-exits — but a real hang under
// --runInBand). unmount()/clear() after each test removes it along with the
// focus/online-manager listeners QueryClientProvider registered.
//
// Mutations schedule the same kind of gc timer (Mutation#scheduleGc), but
// MutationCache#clear() — unlike QueryCache#clear() — never calls
// mutation.destroy() to cancel it (see @tanstack/query-core's
// mutationCache.ts), so queryClient.clear() alone doesn't reach it. Since a
// send-reply mutation settles in every test here, mutations: { gcTime: 0 }
// makes that timer fire (and self-clear) on the next tick instead of
// lingering for 5 real minutes.
let activeQueryClient: QueryClient | undefined;

afterEach(() => {
  activeQueryClient?.unmount();
  activeQueryClient?.clear();
  activeQueryClient = undefined;
});

async function renderWithQuery(ui: React.ReactElement) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { gcTime: 0 } },
  });
  activeQueryClient = queryClient;
  return await render(<QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>);
}

describe('Conversation detail + reply', () => {
  beforeEach(() => jest.clearAllMocks());

  it('renders messages from GET /inbox/conversations/:id/messages', async () => {
    inboxApi.listMessages.mockResolvedValue({
      messages: [
        {
          id: 'm1',
          conversationId: 'conv-1',
          direction: 'INBOUND',
          type: 'TEXT',
          status: 'RECEIVED',
          body: 'Hello there',
          templateName: null,
          metaMessageId: null,
          safeErrorMessage: null,
          sentAt: null,
          deliveredAt: null,
          readAt: null,
          failedAt: null,
          createdAt: new Date().toISOString(),
        },
      ],
    });

    await renderWithQuery(<ConversationDetailScreen />);
    await waitFor(() => expect(screen.getByText('Hello there')).toBeTruthy());
  });

  it('sends a reply with the composer body via POST /inbox/conversations/:id/reply', async () => {
    const recentInbound = new Date().toISOString();
    inboxApi.listMessages.mockResolvedValue({
      messages: [
        {
          id: 'm1',
          conversationId: 'conv-1',
          direction: 'INBOUND',
          type: 'TEXT',
          status: 'RECEIVED',
          body: 'Hi',
          templateName: null,
          metaMessageId: null,
          safeErrorMessage: null,
          sentAt: null,
          deliveredAt: null,
          readAt: null,
          failedAt: null,
          createdAt: recentInbound,
        },
      ],
    });
    inboxApi.sendReply.mockResolvedValue({ message: {} });

    await renderWithQuery(<ConversationDetailScreen />);
    await waitFor(() => expect(screen.getByTestId('reply-input')).toBeTruthy());

    fireEvent.changeText(screen.getByTestId('reply-input'), 'Thanks for reaching out!');
    // The composer is only enabled once the window-open state has settled
    // (from the loaded messages) *and* there's draft text — both must be
    // true before the Send button's onPress will do anything.
    await waitFor(() => expect(screen.getByTestId('send-reply').props.accessibilityState?.disabled).toBe(false));

    await waitFor(() => {
      fireEvent.press(screen.getByTestId('send-reply'));
      expect(inboxApi.sendReply).toHaveBeenCalledWith('conv-1', 'Thanks for reaching out!', expect.any(String));
    });
  });

  it('shows the sent message immediately (optimistically), before the server responds', async () => {
    inboxApi.listMessages.mockResolvedValue({
      messages: [
        {
          id: 'm1',
          conversationId: 'conv-1',
          direction: 'INBOUND',
          type: 'TEXT',
          status: 'RECEIVED',
          body: 'Hi',
          templateName: null,
          metaMessageId: null,
          safeErrorMessage: null,
          sentAt: null,
          deliveredAt: null,
          readAt: null,
          failedAt: null,
          createdAt: new Date().toISOString(),
        },
      ],
    });
    // Doesn't resolve until settled below — proves the message renders
    // without waiting on the server response at all. Captured (rather than
    // left permanently pending) so nothing is still in flight once the test
    // ends: an unsettled mutation's retryer stays subscribed to react-query's
    // online/focus managers indefinitely, which otherwise leaks past this
    // test and keeps Jest's process alive under --runInBand.
    let resolveSend: ((value: { message: Record<string, unknown> }) => void) | undefined;
    inboxApi.sendReply.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveSend = resolve;
        }),
    );

    await renderWithQuery(<ConversationDetailScreen />);
    await waitFor(() => expect(screen.getByTestId('reply-input')).toBeTruthy());

    fireEvent.changeText(screen.getByTestId('reply-input'), 'Hello optimistic');
    await waitFor(() => expect(screen.getByTestId('send-reply').props.accessibilityState?.disabled).toBe(false));
    fireEvent.press(screen.getByTestId('send-reply'));

    // The optimistic write lands via react-query's cache-notification
    // scheduler (a macrotask), not synchronously within fireEvent.press —
    // waitFor lets that flush before asserting.
    await waitFor(() => expect(screen.getByText('Hello optimistic')).toBeTruthy());
    // The draft clears immediately too, same as a real send.
    expect(screen.getByTestId('reply-input').props.value).toBe('');

    await act(async () => {
      resolveSend?.({ message: {} });
    });
  });

  it('replaces the optimistic message with the confirmed one once the server responds', async () => {
    inboxApi.listMessages.mockResolvedValue({
      messages: [
        {
          id: 'm1',
          conversationId: 'conv-1',
          direction: 'INBOUND',
          type: 'TEXT',
          status: 'RECEIVED',
          body: 'Hi',
          templateName: null,
          metaMessageId: null,
          safeErrorMessage: null,
          sentAt: null,
          deliveredAt: null,
          readAt: null,
          failedAt: null,
          createdAt: new Date().toISOString(),
        },
      ],
    });
    let resolveSend: ((value: { message: Record<string, unknown> }) => void) | undefined;
    inboxApi.sendReply.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveSend = resolve;
        }),
    );

    await renderWithQuery(<ConversationDetailScreen />);
    await waitFor(() => expect(screen.getByTestId('reply-input')).toBeTruthy());

    fireEvent.changeText(screen.getByTestId('reply-input'), 'Confirm me');
    await waitFor(() => expect(screen.getByTestId('send-reply').props.accessibilityState?.disabled).toBe(false));
    fireEvent.press(screen.getByTestId('send-reply'));
    await waitFor(() => expect(screen.getByText('Confirm me')).toBeTruthy());

    await act(async () => {
      resolveSend?.({
        message: {
          id: 'real-server-id',
          conversationId: 'conv-1',
          direction: 'OUTBOUND',
          type: 'TEXT',
          status: 'SENT',
          body: 'Confirm me',
          templateName: null,
          metaMessageId: 'wamid.real',
          safeErrorMessage: null,
          sentAt: new Date().toISOString(),
          deliveredAt: null,
          readAt: null,
          failedAt: null,
          createdAt: new Date().toISOString(),
        },
      });
    });

    // Still exactly one bubble with this text — confirmed replaces the
    // optimistic entry rather than appearing alongside it.
    expect(screen.getAllByText('Confirm me')).toHaveLength(1);
  });

  it('marks a failed send as "Failed to send" with a Retry action, and Retry resends the same text', async () => {
    inboxApi.listMessages.mockResolvedValue({
      messages: [
        {
          id: 'm1',
          conversationId: 'conv-1',
          direction: 'INBOUND',
          type: 'TEXT',
          status: 'RECEIVED',
          body: 'Hi',
          templateName: null,
          metaMessageId: null,
          safeErrorMessage: null,
          sentAt: null,
          deliveredAt: null,
          readAt: null,
          failedAt: null,
          createdAt: new Date().toISOString(),
        },
      ],
    });
    inboxApi.sendReply.mockRejectedValueOnce(new Error('Meta rejected this message.'));

    await renderWithQuery(<ConversationDetailScreen />);
    await waitFor(() => expect(screen.getByTestId('reply-input')).toBeTruthy());

    fireEvent.changeText(screen.getByTestId('reply-input'), 'Will fail');
    await waitFor(() => expect(screen.getByTestId('send-reply').props.accessibilityState?.disabled).toBe(false));

    await act(async () => {
      fireEvent.press(screen.getByTestId('send-reply'));
    });

    await waitFor(() => expect(screen.getByText('Failed to send')).toBeTruthy());
    expect(screen.getByText('Will fail')).toBeTruthy();

    inboxApi.sendReply.mockResolvedValueOnce({
      message: {
        id: 'real-retry-id',
        conversationId: 'conv-1',
        direction: 'OUTBOUND',
        type: 'TEXT',
        status: 'SENT',
        body: 'Will fail',
        templateName: null,
        metaMessageId: 'wamid.retry',
        safeErrorMessage: null,
        sentAt: new Date().toISOString(),
        deliveredAt: null,
        readAt: null,
        failedAt: null,
        createdAt: new Date().toISOString(),
      },
    });

    await act(async () => {
      fireEvent.press(screen.getByText('Retry'));
    });

    expect(inboxApi.sendReply).toHaveBeenLastCalledWith('conv-1', 'Will fail', expect.any(String));
    await waitFor(() => expect(screen.queryByText('Failed to send')).toBeNull());
    // Message stays in the chat throughout — never removed while pending or failed.
    expect(screen.getByText('Will fail')).toBeTruthy();
  });

  it('scrolls to the newest message when the keyboard opens (Android keyboard-overlap fix)', async () => {
    inboxApi.listMessages.mockResolvedValue({
      messages: [
        {
          id: 'm1',
          conversationId: 'conv-1',
          direction: 'INBOUND',
          type: 'TEXT',
          status: 'RECEIVED',
          body: 'Hi',
          templateName: null,
          metaMessageId: null,
          safeErrorMessage: null,
          sentAt: null,
          deliveredAt: null,
          readAt: null,
          failedAt: null,
          createdAt: new Date().toISOString(),
        },
      ],
    });

    const scrollToEndSpy = jest.spyOn(FlatList.prototype, 'scrollToEnd').mockImplementation(() => {});
    // KeyboardAvoidingView is mocked to a plain View above (module-level),
    // so this is unambiguously the screen's own listener.
    let showListener: ((event: unknown) => void) | undefined;
    const addListenerSpy = jest
      .spyOn(Keyboard, 'addListener')
      .mockImplementation((eventName: KeyboardEventName, listener) => {
        if (eventName === 'keyboardDidShow' || eventName === 'keyboardWillShow') {
          showListener = listener as (event: unknown) => void;
        }
        return { remove: jest.fn() } as unknown as ReturnType<typeof Keyboard.addListener>;
      });

    try {
      await renderWithQuery(<ConversationDetailScreen />);
      await waitFor(() => expect(screen.getByText('Hi')).toBeTruthy());

      expect(showListener).toBeDefined();
      scrollToEndSpy.mockClear();

      await act(async () => {
        showListener?.({ endCoordinates: { height: 300, screenX: 0, screenY: 0, width: 0 } });
      });

      expect(scrollToEndSpy).toHaveBeenCalledWith({ animated: true });
    } finally {
      scrollToEndSpy.mockRestore();
      addListenerSpy.mockRestore();
    }
  });

  it('disables the composer when the 24h customer-service window is closed', async () => {
    const staleInbound = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
    inboxApi.listMessages.mockResolvedValue({
      messages: [
        {
          id: 'm1',
          conversationId: 'conv-1',
          direction: 'INBOUND',
          type: 'TEXT',
          status: 'RECEIVED',
          body: 'Old message',
          templateName: null,
          metaMessageId: null,
          safeErrorMessage: null,
          sentAt: null,
          deliveredAt: null,
          readAt: null,
          failedAt: null,
          createdAt: staleInbound,
        },
      ],
    });

    await renderWithQuery(<ConversationDetailScreen />);
    await waitFor(() => expect(screen.getByTestId('reply-input')).toBeTruthy());

    fireEvent.changeText(screen.getByTestId('reply-input'), 'Should not send');
    expect(screen.getByTestId('send-reply').props.accessibilityState?.disabled).toBe(true);
  });
});
