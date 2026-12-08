import { Platform } from 'react-native';
import * as Notifications from 'expo-notifications';

export const NOTIFICATION_CHANNELS = {
  messages: 'messages',
  campaigns: 'campaigns',
} as const;

/**
 * Android requires a channel to exist before a notification can target it.
 * Two channels for the three Phase 1 event types: incoming WhatsApp message
 * uses "messages"; campaign completed/failed both use "campaigns" (they're
 * the same category from a user-preference point of view — someone who
 * mutes campaign notifications wants to mute both outcomes).
 */
export async function setupNotificationChannels(): Promise<void> {
  if (Platform.OS !== 'android') return;

  await Notifications.setNotificationChannelAsync(NOTIFICATION_CHANNELS.messages, {
    name: 'Inbox messages',
    description: 'New incoming WhatsApp messages',
    importance: Notifications.AndroidImportance.HIGH,
    vibrationPattern: [0, 250, 250, 250],
  });

  await Notifications.setNotificationChannelAsync(NOTIFICATION_CHANNELS.campaigns, {
    name: 'Campaigns',
    description: 'Campaign completed or failed',
    importance: Notifications.AndroidImportance.DEFAULT,
  });
}
