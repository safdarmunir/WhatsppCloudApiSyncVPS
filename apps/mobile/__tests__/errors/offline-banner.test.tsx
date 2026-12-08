import * as React from 'react';
import { act, render, screen, waitFor } from '@testing-library/react-native';
import { OfflineBanner } from '../../src/components';

let netInfoListener: ((state: { isConnected: boolean | null }) => void) | null = null;

jest.mock('@react-native-community/netinfo', () => ({
  addEventListener: jest.fn((listener) => {
    netInfoListener = listener;
    return jest.fn();
  }),
}));

describe('OfflineBanner', () => {
  beforeEach(() => {
    netInfoListener = null;
  });

  it('is hidden until NetInfo reports disconnected, then reappears/hides as connectivity changes', async () => {
    await render(<OfflineBanner />);
    expect(screen.queryByTestId('offline-banner')).toBeNull();

    await act(async () => {
      netInfoListener?.({ isConnected: false });
    });
    await waitFor(() => expect(screen.getByTestId('offline-banner')).toBeTruthy());

    await act(async () => {
      netInfoListener?.({ isConnected: true });
    });
    await waitFor(() => expect(screen.queryByTestId('offline-banner')).toBeNull());
  });

  it('treats an unknown connectivity state as online (no false-positive flash on launch)', async () => {
    await render(<OfflineBanner />);
    await act(async () => {
      netInfoListener?.({ isConnected: null });
    });
    expect(screen.queryByTestId('offline-banner')).toBeNull();
  });
});
