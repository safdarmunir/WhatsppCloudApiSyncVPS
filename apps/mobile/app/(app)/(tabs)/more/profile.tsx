import * as React from 'react';
import { Alert, Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';
import * as Notifications from 'expo-notifications';
import Constants from 'expo-constants';
import { Ionicons } from '@expo/vector-icons';
import { router } from 'expo-router';
import { useAuth } from '../../../../src/auth/auth-context';
import { useOnboardingStatus, useWhatsAppConnection } from '../../../../src/hooks';
import { registerForPushNotifications, type PushRegistrationResult } from '../../../../src/notifications/register';
import { StatusBadge } from '../../../../src/components';
import { Avatar } from '../../../../src/components/inbox';
import { colors } from '../../../../src/theme/colors';
import { API_BASE_URL } from '../../../../src/lib/env';

export default function ProfileScreen() {
  const { user, tenant, workspaces, logout } = useAuth();
  const onboarding = useOnboardingStatus();
  const connection = useWhatsAppConnection();
  const [pushResult, setPushResult] = React.useState<PushRegistrationResult | null>(null);
  const [registering, setRegistering] = React.useState(false);
  const [refreshing, setRefreshing] = React.useState(false);

  const handleRegisterPush = React.useCallback(async () => {
    setRegistering(true);
    try {
      const result = await registerForPushNotifications();
      setPushResult(result);
    } finally {
      setRegistering(false);
    }
  }, []);

  const handleSendTestNotification = React.useCallback(async () => {
    await Notifications.scheduleNotificationAsync({
      content: {
        title: 'CloudVision',
        body: 'Foundation check — notifications are wired up on this device.',
      },
      trigger: { seconds: 3, type: Notifications.SchedulableTriggerInputTypes.TIME_INTERVAL },
    });
  }, []);

  const handleLogout = React.useCallback(() => {
    Alert.alert('Sign out', 'Are you sure you want to sign out?', [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Sign out', style: 'destructive', onPress: () => logout() },
    ]);
  }, [logout]);

  const handleRefreshConnection = React.useCallback(async () => {
    setRefreshing(true);
    try {
      await connection.refetch();
    } finally {
      setRefreshing(false);
    }
  }, [connection]);

  const displayName = user?.displayName ?? null;
  const planLabel = onboarding.data?.planName ?? onboarding.data?.planCode ?? null;
  const subscriptionStatus = onboarding.data?.subscriptionStatus ?? null;
  const isConnectionLive = connection.data?.status === 'CONNECTED';

  const appVersion = Constants.expoConfig?.version ?? null;
  // Deprecated in favor of expo-application's Application.nativeBuildVersion,
  // but that's a separate dependency this app doesn't otherwise need —
  // Constants.nativeBuildVersion still reports the real native build number
  // and needs nothing extra installed.
  const buildNumber = Constants.nativeBuildVersion ?? null;
  const environment = __DEV__ ? 'Development' : 'Production';

  return (
    <ScrollView
      style={styles.container}
      contentContainerStyle={styles.content}
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={handleRefreshConnection} tintColor={colors.primary} />}
    >
      {/* Profile header */}
      <View style={styles.headerCard}>
        <Avatar label={displayName ?? user?.email ?? '?'} seed={user?.id ?? 'me'} size={72} />
        <Text style={styles.name}>{displayName ?? user?.email ?? 'Account'}</Text>
        {user?.email ? <Text style={styles.email}>{user.email}</Text> : null}
        {planLabel || subscriptionStatus ? (
          <View style={styles.badgeRow}>
            {planLabel ? (
              <View style={styles.planBadge}>
                <Text style={styles.planBadgeText}>{planLabel}</Text>
              </View>
            ) : null}
            {subscriptionStatus ? <StatusBadge status={subscriptionStatus} /> : null}
          </View>
        ) : null}
      </View>

      {/* WhatsApp Business card */}
      <View style={styles.card} testID="whatsapp-business-card">
        <View style={styles.cardHeaderRow}>
          <View style={styles.cardHeaderLeft}>
            <Ionicons name="logo-whatsapp" size={18} color={colors.fabGreen} />
            <Text style={styles.cardTitle}>WhatsApp Business</Text>
          </View>
          <View style={styles.cardHeaderRight}>
            {isConnectionLive ? (
              <View style={styles.liveBadge}>
                <View style={styles.liveDot} />
                <Text style={styles.liveText}>LIVE</Text>
              </View>
            ) : null}
            <Pressable
              onPress={handleRefreshConnection}
              hitSlop={10}
              disabled={connection.isRefetching}
              accessibilityRole="button"
              testID="whatsapp-refresh"
            >
              <Ionicons
                name="refresh-outline"
                size={19}
                color={connection.isRefetching ? colors.textMuted : colors.text}
              />
            </Pressable>
          </View>
        </View>

        {connection.isLoading ? (
          <Text style={styles.mutedText}>Loading…</Text>
        ) : connection.data ? (
          <>
            <View style={styles.statusRow}>
              <StatusBadge status={connection.data.status} />
            </View>
            <InfoRow label="Phone number" value={connection.data.displayPhoneNumber} />
            <InfoRow label="Verified business name" value={connection.data.verifiedDisplayName} />
            <InfoRow label="Quality rating" value={connection.data.qualityRating} last />
          </>
        ) : (
          <Text style={styles.mutedText}>
            {connection.isError ? 'Unable to load connection status.' : 'Not connected yet.'}
          </Text>
        )}
      </View>

      {/* Account information — only fields the API actually returns */}
      <View style={styles.card}>
        <Text style={styles.cardTitle}>Account Information</Text>
        <InfoRow label="Full name" value={user?.displayName ?? null} />
        <InfoRow label="Email" value={user?.email ?? null} />
        <InfoRow label="Company" value={tenant?.companyName ?? null} />
        <InfoRow label="Organization" value={tenant?.organizationName ?? null} />
        <InfoRow label="Role" value={tenant?.role ? tenant.role.replaceAll('_', ' ') : null} />
        <InfoRow label="Plan" value={planLabel} />
        <InfoRow label="User ID" value={user?.id ?? null} mono last />
        {workspaces.length > 1 ? (
          <Pressable
            onPress={() => router.push('/(auth)/select-workspace')}
            style={styles.linkButton}
            accessibilityRole="button"
          >
            <Text style={styles.linkText}>Switch workspace</Text>
          </Pressable>
        ) : null}
      </View>

      {/* Push notifications — existing foundation feature, preserved as-is */}
      <View style={styles.card}>
        <Text style={styles.cardTitle}>Push Notifications</Text>
        <Text style={styles.mutedText}>
          Foundation only — this device can register for push, but no server-side sender is wired up yet
          (incoming message / campaign completed / campaign failed).
        </Text>
        <Pressable style={styles.button} onPress={handleRegisterPush} disabled={registering} accessibilityRole="button">
          <Text style={styles.buttonText}>{registering ? 'Registering…' : 'Register this device'}</Text>
        </Pressable>
        {pushResult ? (
          <Text style={styles.mutedText} testID="push-registration-result">
            {pushResult.status === 'registered'
              ? `Registered. Token: ${pushResult.expoPushToken}`
              : (pushResult.message ?? pushResult.status)}
          </Text>
        ) : null}
        <Pressable style={styles.buttonSecondary} onPress={handleSendTestNotification} accessibilityRole="button">
          <Text style={styles.buttonSecondaryText}>Send test notification (local)</Text>
        </Pressable>
      </View>

      {/* Application information */}
      <View style={styles.card}>
        <Text style={styles.cardTitle}>Application Information</Text>
        <InfoRow label="App version" value={appVersion} />
        <InfoRow label="Build number" value={buildNumber} />
        <InfoRow label="Environment" value={environment} />
        <InfoRow label="API base URL" value={API_BASE_URL} mono last />
      </View>

      <Pressable style={styles.logoutButton} onPress={handleLogout} accessibilityRole="button" testID="logout-button">
        <Ionicons name="log-out-outline" size={18} color={colors.danger} />
        <Text style={styles.logoutText}>Sign out</Text>
      </Pressable>
    </ScrollView>
  );
}

function InfoRow({
  label,
  value,
  mono,
  last,
}: {
  label: string;
  value: string | null;
  mono?: boolean;
  last?: boolean;
}) {
  return (
    <View style={[styles.infoRow, last && styles.infoRowLast]}>
      <Text style={styles.infoLabel}>{label}</Text>
      <Text style={[styles.infoValue, mono && styles.infoValueMono]} numberOfLines={1}>
        {value ?? '—'}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.background },
  content: { padding: 16, gap: 14, paddingBottom: 32 },
  headerCard: {
    backgroundColor: colors.surface,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: 16,
    padding: 22,
    alignItems: 'center',
    gap: 4,
  },
  name: { color: colors.text, fontSize: 19, fontWeight: '700', marginTop: 12 },
  email: { color: colors.textMuted, fontSize: 13 },
  badgeRow: { flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 10 },
  planBadge: {
    backgroundColor: colors.surfaceAlt,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: 20,
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
  planBadgeText: { color: colors.text, fontSize: 12, fontWeight: '700' },
  card: {
    backgroundColor: colors.surface,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: 14,
    padding: 16,
    gap: 4,
  },
  cardHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 6,
  },
  cardHeaderLeft: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  cardHeaderRight: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  cardTitle: { color: colors.text, fontSize: 14.5, fontWeight: '700' },
  statusRow: { marginBottom: 4 },
  liveBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    backgroundColor: 'rgba(0,168,132,0.15)',
    borderRadius: 10,
    paddingHorizontal: 8,
    paddingVertical: 3,
  },
  liveDot: { width: 6, height: 6, borderRadius: 3, backgroundColor: colors.fabGreen },
  liveText: { color: colors.fabGreen, fontSize: 10.5, fontWeight: '800', letterSpacing: 0.5 },
  mutedText: { color: colors.textMuted, fontSize: 12.5, marginTop: 2, marginBottom: 4 },
  infoRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: 12,
    paddingVertical: 9,
    borderBottomColor: colors.border,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  infoRowLast: { borderBottomWidth: 0 },
  infoLabel: { color: colors.textMuted, fontSize: 13 },
  infoValue: { color: colors.text, fontSize: 13, fontWeight: '600', flexShrink: 1, textAlign: 'right' },
  infoValueMono: { fontFamily: 'monospace', fontWeight: '400', fontSize: 12 },
  linkButton: { marginTop: 10 },
  linkText: { color: colors.info, fontWeight: '600', fontSize: 13 },
  button: {
    backgroundColor: colors.primary,
    borderRadius: 10,
    paddingVertical: 11,
    alignItems: 'center',
    marginTop: 10,
  },
  buttonText: { color: colors.primaryText, fontWeight: '700' },
  buttonSecondary: {
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: 10,
    paddingVertical: 11,
    alignItems: 'center',
    marginTop: 8,
  },
  buttonSecondaryText: { color: colors.text, fontWeight: '600' },
  logoutButton: {
    flexDirection: 'row',
    justifyContent: 'center',
    alignItems: 'center',
    gap: 8,
    borderColor: colors.danger,
    borderWidth: 1,
    borderRadius: 12,
    paddingVertical: 13,
  },
  logoutText: { color: colors.danger, fontWeight: '700', fontSize: 15 },
});
