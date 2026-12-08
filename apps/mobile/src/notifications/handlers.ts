import * as React from 'react';
import * as Notifications from 'expo-notifications';
import { router } from 'expo-router';

/**
 * Foreground presentation — shows the banner/plays a sound even while the
 * app is open, since there's no in-app inbox "new message" indicator beyond
 * polling (see useConversations' POLL_INTERVAL_MS).
 */
Notifications.setNotificationHandler({
  handleNotification: async () => ({
    shouldShowBanner: true,
    shouldShowList: true,
    shouldPlaySound: true,
    shouldSetBadge: false,
  }),
});

/**
 * Payload convention a future send-integration task should follow:
 * `{ type: 'message', conversationId }` or `{ type: 'campaign', campaignId }`.
 * No sender exists yet (see src/notifications/register.ts) — this listener
 * can be exercised today only via a locally-scheduled test notification
 * (see the Profile screen's "Send test notification" action), not a live
 * end-to-end push.
 */
function handleNotificationData(data: unknown): void {
  if (!data || typeof data !== 'object') return;
  const payload = data as Record<string, unknown>;

  if (payload.type === 'message' && typeof payload.conversationId === 'string') {
    router.push(`/(app)/(tabs)/inbox/${payload.conversationId}`);
    return;
  }
  if (payload.type === 'campaign' && typeof payload.campaignId === 'string') {
    router.push(`/(app)/(tabs)/campaigns/${payload.campaignId}`);
  }
}

/** Mount once near the app root — wires notification taps to in-app navigation for the lifetime of the app. */
export function useNotificationResponseRouter(): void {
  React.useEffect(() => {
    const subscription = Notifications.addNotificationResponseReceivedListener((response) => {
      handleNotificationData(response.notification.request.content.data);
    });

    // A notification that launched the app cold isn't delivered through the
    // listener above — check for it once on mount.
    Notifications.getLastNotificationResponseAsync().then((response) => {
      if (response) handleNotificationData(response.notification.request.content.data);
    });

    return () => subscription.remove();
  }, []);
}
