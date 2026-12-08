import * as React from 'react';
import { RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useWhatsAppConnection } from '../../../../src/hooks';
import { ErrorState, LoadingSpinner, StatusBadge, WebPortalButton } from '../../../../src/components';
import { colors } from '../../../../src/theme/colors';

export default function WhatsAppConnectionScreen() {
  const { data: connection, isLoading, isError, error, refetch, isRefetching } = useWhatsAppConnection();

  if (isLoading) return <LoadingSpinner />;
  if (isError || !connection) {
    return <ErrorState message={error instanceof Error ? error.message : undefined} onRetry={() => refetch()} />;
  }

  const notConnected = connection.status === 'NOT_CONNECTED' || connection.status === 'DISCONNECTED';

  return (
    <ScrollView
      style={styles.container}
      contentContainerStyle={styles.content}
      refreshControl={<RefreshControl refreshing={isRefetching} onRefresh={() => refetch()} tintColor={colors.primary} />}
    >
      <View style={styles.card}>
        <View style={styles.statusRow}>
          <StatusBadge status={connection.status} />
        </View>

        <InfoRow label="Method" value={connection.connectionMethod === 'EMBEDDED_SIGNUP' ? 'Meta Embedded Signup' : 'Manual setup'} />
        <InfoRow label="Phone number" value={connection.displayPhoneNumber} />
        <InfoRow label="Verified name" value={connection.verifiedDisplayName} />
        <InfoRow label="Quality rating" value={connection.qualityRating} />
        <InfoRow label="Webhook" value={connection.webhookSubscriptionStatus} />
        <InfoRow label="Access token" value={connection.hasAccessToken ? connection.maskedAccessTokenHint : 'Not set'} />
        <InfoRow
          label="Last synced"
          value={connection.lastMetaApiSuccessAt ? new Date(connection.lastMetaApiSuccessAt).toLocaleString() : null}
          last
        />
      </View>

      <View style={styles.footer}>
        <WebPortalButton
          path="/settings/integrations/whatsapp"
          label={notConnected ? 'Connect WhatsApp (Web Portal)' : 'Manage connection (Web Portal)'}
        />
      </View>
    </ScrollView>
  );
}

function InfoRow({ label, value, last }: { label: string; value: string | null; last?: boolean }) {
  return (
    <View style={[styles.infoRow, last && styles.infoRowLast]}>
      <Text style={styles.infoLabel}>{label}</Text>
      <Text style={styles.infoValue}>{value ?? '—'}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.background },
  content: { padding: 16 },
  card: {
    backgroundColor: colors.surface,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: 14,
    padding: 16,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.15,
    shadowRadius: 4,
    elevation: 1,
  },
  statusRow: { marginBottom: 8 },
  infoRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    paddingVertical: 10,
    borderBottomColor: colors.border,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  infoRowLast: { borderBottomWidth: 0, paddingBottom: 0 },
  infoLabel: { color: colors.textMuted, fontSize: 13 },
  infoValue: { color: colors.text, fontSize: 13, fontWeight: '500', flexShrink: 1, textAlign: 'right' },
  footer: { marginTop: 20 },
});
