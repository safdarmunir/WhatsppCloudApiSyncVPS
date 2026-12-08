import { Platform } from 'react-native';
import * as Device from 'expo-device';
import * as Notifications from 'expo-notifications';
import Constants from 'expo-constants';
import { devicesApi } from '../api/endpoints';
import { setupNotificationChannels } from './channels';

export interface PushRegistrationResult {
  status: 'registered' | 'denied' | 'unsupported' | 'error';
  expoPushToken?: string;
  message?: string;
}

/**
 * Foundation only — this gets the device a real Expo push token and
 * persists it server-side (POST /devices/push-token), but nothing in the
 * backend sends to it yet (no code path pushes on incoming message /
 * campaign completed / campaign failed — that requires wiring the webhook
 * handler and campaign dispatch service, out of Phase 1 scope). Safe to call
 * on every launch; registration is idempotent (upsert by token).
 */
export async function registerForPushNotifications(): Promise<PushRegistrationResult> {
  if (!Device.isDevice) {
    return { status: 'unsupported', message: 'Push notifications require a physical device.' };
  }

  await setupNotificationChannels();

  const existing = await Notifications.getPermissionsAsync();
  let finalStatus = existing.status;
  if (finalStatus !== 'granted') {
    const requested = await Notifications.requestPermissionsAsync();
    finalStatus = requested.status;
  }

  if (finalStatus !== 'granted') {
    return { status: 'denied', message: 'Notification permission was not granted.' };
  }

  const projectId =
    Constants.expoConfig?.extra?.eas?.projectId ?? Constants.easConfig?.projectId ?? undefined;

  try {
    const { data: expoPushToken } = await Notifications.getExpoPushTokenAsync(
      projectId ? { projectId } : undefined,
    );

    await devicesApi.registerPushToken(expoPushToken, Platform.OS === 'ios' ? 'ios' : 'android');

    return { status: 'registered', expoPushToken };
  } catch (error) {
    return {
      status: 'error',
      message: error instanceof Error ? error.message : 'Could not obtain a push token.',
    };
  }
}
