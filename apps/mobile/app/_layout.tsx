import * as React from 'react';
import { AppState, type AppStateStatus, StyleSheet } from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { StatusBar } from 'expo-status-bar';
import * as SplashScreen from 'expo-splash-screen';
import { Slot } from 'expo-router';
import { focusManager, onlineManager } from '@tanstack/react-query';
import { PersistQueryClientProvider } from '@tanstack/react-query-persist-client';
import NetInfo from '@react-native-community/netinfo';
import { createQueryClient } from '../src/api/query-client';
import { asyncStoragePersister, PERSISTED_QUERY_MAX_AGE_MS } from '../src/api/persister';
import { AuthProvider, useAuth } from '../src/auth/auth-context';
import { OfflineBanner } from '../src/components';
import { useNotificationResponseRouter } from '../src/notifications/handlers';
import { colors } from '../src/theme/colors';

// Keep the native splash screen up until the auth-restoration check (see
// AuthProvider) resolves, instead of letting it auto-hide the instant the
// first JS frame paints — without this, a slow device briefly flashes an
// empty/blank screen between the splash disappearing and the login-vs-
// dashboard redirect landing. Must run at module scope, before RootLayout
// ever renders. Swallow rejections: calling this more than once (e.g. Fast
// Refresh in dev) throws, which is harmless.
SplashScreen.preventAutoHideAsync().catch(() => {});

// react-query's focus-driven refetch defaults to the web `visibilitychange`
// event, which never fires in React Native — this is the documented RN
// recipe for wiring it to AppState instead, so returning to the
// foregrounded app refetches stale queries the same way tabbing back to a
// browser tab would.
function onAppStateChange(status: AppStateStatus): void {
  focusManager.setFocused(status === 'active');
}

// react-query's default online detection reads `navigator.onLine`, which
// doesn't meaningfully exist in React Native — without this, queries can
// keep retrying (and eventually giving up) instead of pausing cleanly
// while offline and resuming the moment connectivity returns. Registered
// once at module scope, same rationale as the splash-screen call above.
onlineManager.setEventListener((setOnline) => {
  return NetInfo.addEventListener((state) => {
    setOnline(state.isConnected === true && state.isInternetReachable !== false);
  });
});

/** Hides the native splash screen once session restoration has resolved (no longer 'loading') — must render inside AuthProvider to read its status. */
function SplashGate({ children }: { children: React.ReactNode }) {
  const { status } = useAuth();

  React.useEffect(() => {
    if (status !== 'loading') {
      SplashScreen.hideAsync().catch(() => {});
    }
  }, [status]);

  return <>{children}</>;
}

export default function RootLayout() {
  const [queryClient] = React.useState(() => createQueryClient());

  React.useEffect(() => {
    const subscription = AppState.addEventListener('change', onAppStateChange);
    return () => subscription.remove();
  }, []);

  useNotificationResponseRouter();

  return (
    <GestureHandlerRootView style={styles.flex}>
      <SafeAreaProvider>
        <PersistQueryClientProvider
          client={queryClient}
          persistOptions={{
            persister: asyncStoragePersister,
            maxAge: PERSISTED_QUERY_MAX_AGE_MS,
            // Only ever replay read data on restore — a pending mutation
            // (e.g. a half-sent inbox reply) is never resumed from a killed
            // app, since there's no conflict/retry-queue handling for that.
            dehydrateOptions: { shouldDehydrateMutation: () => false },
          }}
        >
          <AuthProvider>
            <SplashGate>
              <StatusBar style="light" />
              <OfflineBanner />
              <Slot />
            </SplashGate>
          </AuthProvider>
        </PersistQueryClientProvider>
      </SafeAreaProvider>
    </GestureHandlerRootView>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1, backgroundColor: colors.background },
});
