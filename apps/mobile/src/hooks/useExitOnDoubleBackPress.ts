import * as React from 'react';
import { BackHandler, ToastAndroid, Platform } from 'react-native';
import { useFocusEffect } from 'expo-router';

const EXIT_WINDOW_MS = 2000;

/**
 * Standard Android UX for a tab's root screen: hardware back doesn't
 * navigate anywhere from here (there's nowhere to go — it's a tab root), so
 * the first press shows a hint and the second press within the window exits
 * the app. Detail/nested screens need no special handling — expo-router's
 * stack already maps hardware back to "go back" there.
 */
export function useExitOnDoubleBackPress(): void {
  const lastPressRef = React.useRef<number>(0);

  useFocusEffect(
    React.useCallback(() => {
      if (Platform.OS !== 'android') return undefined;

      const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
        const now = Date.now();
        if (now - lastPressRef.current < EXIT_WINDOW_MS) {
          BackHandler.exitApp();
          return true;
        }
        lastPressRef.current = now;
        ToastAndroid.show('Press back again to exit', ToastAndroid.SHORT);
        return true;
      });

      return () => subscription.remove();
    }, []),
  );
}
