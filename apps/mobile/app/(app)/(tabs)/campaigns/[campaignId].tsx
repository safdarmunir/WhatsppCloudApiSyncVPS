import * as React from 'react';
import { FlatList, StyleSheet, Text, View } from 'react-native';
import { useLocalSearchParams } from 'expo-router';
import type { CampaignRecipientRow } from '@cloudvision/shared/campaigns';
import { useCampaignDetail, useCampaignReport } from '../../../../src/hooks/useCampaign';
import {
  EmptyState,
  ErrorState,
  ListFooterLoader,
  LoadingSpinner,
  StatusBadge,
  WebPortalButton,
} from '../../../../src/components';
import { colors } from '../../../../src/theme/colors';

export default function CampaignDetailScreen() {
  const { campaignId } = useLocalSearchParams<{ campaignId: string }>();
  const detail = useCampaignDetail(campaignId);
  const report = useCampaignReport(campaignId);

  if (detail.isLoading) return <LoadingSpinner />;
  if (detail.isError || !detail.data) {
    return (
      <ErrorState
        message={detail.error instanceof Error ? detail.error.message : undefined}
        onRetry={() => detail.refetch()}
      />
    );
  }

  const campaign = detail.data;
  const recipients = report.data?.pages.flatMap((page) => page.report.recipients.items) ?? [];
  const counts = report.data?.pages[0]?.report.counts ?? {};

  return (
    <FlatList
      style={styles.container}
      data={recipients}
      keyExtractor={(item) => item.id}
      onEndReachedThreshold={0.4}
      onEndReached={() => {
        if (report.hasNextPage && !report.isFetchingNextPage) report.fetchNextPage();
      }}
      ListFooterComponent={<ListFooterLoader visible={report.isFetchingNextPage} />}
      ListEmptyComponent={report.isLoading ? <LoadingSpinner fullScreen={false} /> : <EmptyState title="No recipients yet" />}
      ListHeaderComponent={
        <View style={styles.header}>
          <Text style={styles.title}>{campaign.name}</Text>
          <StatusBadge status={campaign.status} />

          <View style={styles.summaryRow}>
            <SummaryStat label="Total" value={campaign.totalRecipients} />
            <SummaryStat label="Eligible" value={campaign.eligibleRecipients} />
            <SummaryStat label="Sent" value={counts.SENT ?? 0} />
            <SummaryStat label="Delivered" value={counts.DELIVERED ?? 0} />
            <SummaryStat label="Read" value={counts.READ ?? 0} />
            <SummaryStat label="Failed" value={counts.FAILED ?? 0} />
          </View>

          <WebPortalButton path={`/campaigns/${campaign.id}`} label="Manage campaign (Web Portal)" />

          <Text style={styles.sectionLabel}>Recipients</Text>
        </View>
      }
      renderItem={({ item }) => <RecipientRow recipient={item} />}
      ListFooterComponentStyle={styles.listFooterWrap}
    />
  );
}

function SummaryStat({ label, value }: { label: string; value: number }) {
  return (
    <View style={styles.stat}>
      <Text style={styles.statValue}>{value}</Text>
      <Text style={styles.statLabel}>{label}</Text>
    </View>
  );
}

function RecipientRow({ recipient }: { recipient: CampaignRecipientRow }) {
  return (
    <View style={styles.row} testID={`recipient-${recipient.id}`}>
      <View style={styles.rowMain}>
        <Text style={styles.rowTitle} numberOfLines={1}>
          {recipient.contactName ?? recipient.destination}
        </Text>
        <Text style={styles.rowSubtitle} numberOfLines={1}>
          {recipient.destination}
        </Text>
        {recipient.failureReason ? (
          <Text style={styles.rowError} numberOfLines={2}>
            {recipient.failureReason}
          </Text>
        ) : null}
      </View>
      <StatusBadge status={recipient.status} />
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.background },
  header: { padding: 20, gap: 12 },
  title: { color: colors.text, fontSize: 20, fontWeight: '700' },
  summaryRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 12, marginTop: 8 },
  stat: {
    backgroundColor: colors.surface,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: 8,
    paddingVertical: 10,
    paddingHorizontal: 12,
    minWidth: 84,
  },
  statValue: { color: colors.text, fontSize: 18, fontWeight: '700' },
  statLabel: { color: colors.textMuted, fontSize: 11, marginTop: 2 },
  sectionLabel: { color: colors.text, fontSize: 15, fontWeight: '600', marginTop: 16 },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 12,
    paddingHorizontal: 20,
    borderBottomColor: colors.border,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  rowMain: { flex: 1, marginRight: 12 },
  rowTitle: { color: colors.text, fontSize: 14, fontWeight: '600' },
  rowSubtitle: { color: colors.textMuted, fontSize: 12, marginTop: 2 },
  rowError: { color: colors.danger, fontSize: 11, marginTop: 4 },
  listFooterWrap: { paddingBottom: 12 },
});
