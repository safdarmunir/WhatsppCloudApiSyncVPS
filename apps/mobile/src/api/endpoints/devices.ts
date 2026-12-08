import { apiRequest } from '../client';

export type DevicePlatform = 'ios' | 'android';

/** Foundation only — see src/notifications/register.ts. No sender is wired up yet. */
export function registerPushToken(
  expoPushToken: string,
  platform: DevicePlatform,
): Promise<{ registered: true; id: string }> {
  return apiRequest('/devices/push-token', { method: 'POST', body: { expoPushToken, platform } });
}
