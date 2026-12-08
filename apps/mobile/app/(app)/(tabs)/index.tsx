import * as React from 'react';
import { RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';
import { router } from 'expo-router';
import { useQueryClient } from '@tanstack/react-query';
import { useAuth } from '../../../src/auth/auth-context';
import {
  useCampaigns,
  useConversations,
  useExitOnDoubleBackPress,
  useOnboardingStatus,
  useReadMarkers,
  useWhatsAppConnection,
} from '../../../src/hooks';
import { StatusBadge } from '../../../src/components';
import { colors } from '../../../src/theme/colors';
import { withReadOverlay } from '../../../src/lib/read-overlay';

export default function DashboardScreen() {
  useExitOnDoubleBackPress();
  const { tenant } = useAuth();
  const queryClient = useQueryClient();
  const [refreshing, setRefreshing] = React.useState(false);

  const onboarding = useOnboardingStatus();
  const connection = useWhatsAppConnection();
  const conversations = useConversations();
  const { readMarkers } = useReadMarkers();
  const runningCampaigns = useCampaigns('RUNNING');

  // Same client-side read overlay as the inbox list (see
  // src/lib/read-overlay.ts) — keeps this counter in sync with the inbox
  // badges since both derive from the same overlaid data.
  const unreadCount = React.useMemo(
    () => withReadOverlay(conversations.data ?? [], readMarkers).reduce((sum, c) => sum + c.unreadCount, 0),
    [conversations.data, readMarkers],
  );
  const runningCount = runningCampaigns.data?.pages[0]?.total ?? 0;

  const handleRefresh = React.useCallback(async () => {
    setRefreshing(true);
    try {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['onboarding'] }),
        queryClient.invalidateQueries({ queryKey: ['whatsapp'] }),
        queryClient.invalidateQueries({ queryKey: ['inbox'] }),
        queryClient.invalidateQueries({ queryKey: ['campaigns'] }),
      ]);
    } finally {
      setRefreshing(false);
    }
  }, [queryClient]);

  return (
    <ScrollView
      style={styles.container}
      contentContainerStyle={styles.content}
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={handleRefresh} tintColor={colors.primary} />}
    >
      <Text style={styles.workspaceName}>{tenant?.companyName ?? 'Workspace'}</Text>
      <Text style={styles.workspaceRole}>{tenant?.role.replaceAll('_', ' ')}</Text>

      <View style={styles.cardsRow}>
        <View style={styles.card}>
          <Text style={styles.cardValue}>{unreadCount}</Text>
          <Text style={styles.cardLabel}>Unread messages</Text>
        </View>
        <View style={styles.card}>
          <Text style={styles.cardValue}>{runningCount}</Text>
          <Text style={styles.cardLabel}>Running campaigns</Text>
        </View>
      </View>

      <View style={styles.section} testID="whatsapp-status-card">
        <Text style={styles.sectionTitle}>WhatsApp connection</Text>
        {connection.data ? (
          <StatusBadge status={connection.data.status} />
        ) : (
          <Text style={styles.mutedText}>{connection.isLoading ? 'Loading…' : 'Unavailable'}</Text>
        )}
        {connection.data?.displayPhoneNumber ? (
          <Text style={styles.mutedText}>{connection.data.displayPhoneNumber}</Text>
        ) : null}
        <Text style={styles.link} onPress={() => router.push('/(app)/(tabs)/more/whatsapp-connection')}>
          View details →
        </Text>
      </View>

      {onboarding.data && !onboarding.data.bypassed && onboarding.data.currentStep !== 'COMPLETED' ? (
        <View style={styles.section}>
          <Text style={styles.sectionTitle}>Setup in progress</Text>
          <Text style={styles.mutedText}>
            Your workspace setup ({onboarding.data.currentStep.replaceAll('_', ' ').toLowerCase()}) isn&apos;t
            finished yet. Finish it in the CloudVision Web Portal.
          </Text>
        </View>
      ) : null}
    </ScrollView>
  );
}

// Shared with .card/.section below — same soft-shadow language as the chat
// bubbles/composer/profile cards, so cards read consistently across screens.
const cardShadow = {
  shadowColor: '#000',
  shadowOffset: { width: 0, height: 2 },
  shadowOpacity: 0.15,
  shadowRadius: 4,
  elevation: 1,
} as const;

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.background },
  content: { padding: 16, gap: 14 },
  workspaceName: { color: colors.text, fontSize: 22, fontWeight: '700' },
  workspaceRole: { color: colors.textMuted, fontSize: 13, marginTop: 2, textTransform: 'capitalize' },
  cardsRow: { flexDirection: 'row', gap: 12, marginTop: 8 },
  card: {
    flex: 1,
    backgroundColor: colors.surface,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: 14,
    padding: 16,
    ...cardShadow,
  },
  cardValue: { color: colors.text, fontSize: 26, fontWeight: '700' },
  cardLabel: { color: colors.textMuted, fontSize: 12, marginTop: 4 },
  section: {
    backgroundColor: colors.surface,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: 14,
    padding: 16,
    gap: 6,
    ...cardShadow,
  },
  sectionTitle: { color: colors.text, fontSize: 15, fontWeight: '600', marginBottom: 4 },
  mutedText: { color: colors.textMuted, fontSize: 13 },
  link: { color: colors.info, fontSize: 13, fontWeight: '600', marginTop: 8 },
});
