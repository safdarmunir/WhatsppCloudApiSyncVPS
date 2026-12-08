import * as React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { ErrorState } from '../../src/components';

describe('ErrorState', () => {
  it('renders the provided message and calls onRetry when pressed', async () => {
    const onRetry = jest.fn();
    await render(<ErrorState message="Request failed (500)." onRetry={onRetry} />);
    expect(screen.getByText('Request failed (500).')).toBeTruthy();
    fireEvent.press(screen.getByText('Try again'));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('retrying a failed query actually re-fires the query function', async () => {
    const queryFn = jest.fn().mockRejectedValueOnce(new Error('Network request failed.')).mockResolvedValueOnce('ok');
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    function Probe() {
      const query = useQuery({ queryKey: ['flaky'], queryFn });
      if (query.isLoading) return null;
      if (query.isError) return <ErrorState message={(query.error as Error).message} onRetry={() => query.refetch()} />;
      return null;
    }

    await render(
      <QueryClientProvider client={queryClient}>
        <Probe />
      </QueryClientProvider>,
    );

    await waitFor(() => expect(screen.getByTestId('error-state')).toBeTruthy());
    expect(queryFn).toHaveBeenCalledTimes(1);

    fireEvent.press(screen.getByText('Try again'));
    await waitFor(() => expect(queryFn).toHaveBeenCalledTimes(2));
  });
});
