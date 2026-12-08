import { Redirect, Slot } from 'expo-router';
import { useAuth } from '../../src/auth/auth-context';
import { LoadingSpinner } from '../../src/components';

/**
 * Defensive guard for direct entry into (app) routes (e.g. a notification
 * deep link received while signed out) — mirrors app/index.tsx's routing
 * decision so every path into the authenticated area is gated the same way.
 */
export default function AppLayout() {
  const { status } = useAuth();

  if (status === 'loading') return <LoadingSpinner />;
  if (status === 'signedOut') return <Redirect href="/(auth)/login" />;
  if (status === 'needsWorkspace') return <Redirect href="/(auth)/select-workspace" />;

  return <Slot />;
}
