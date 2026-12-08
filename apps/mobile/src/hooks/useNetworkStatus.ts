import * as React from 'react';
import NetInfo from '@react-native-community/netinfo';

/** True only when we're confident there's no connectivity — an unknown state (isConnected === null) is treated as online to avoid a false "offline" flash on launch. */
export function useNetworkStatus(): { isOffline: boolean } {
  const [isOffline, setIsOffline] = React.useState(false);

  React.useEffect(() => {
    const unsubscribe = NetInfo.addEventListener((state) => {
      setIsOffline(state.isConnected === false);
    });
    return unsubscribe;
  }, []);

  return { isOffline };
}
