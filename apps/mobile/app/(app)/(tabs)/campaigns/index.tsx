import * as React from 'react';
import { FlatList, Pressable, RefreshControl, StyleSheet, Text, View } from 'react-native';
import { router } from 'expo-router';
import type { CampaignSummary } from '@cloudvision/shared/campaigns';
import { useCampaigns, useExitOnDoubleBackPress } from '../../../../src/hooks';
import { EmptyState, ErrorState, ListFooterLoader, LoadingSpinner, StatusBadge, WebPortalButton } from '../../../../src/components';
import { colors } from '../../../../src/theme/colors';

export default function CampaignsListScreen() {
  useExitOnDoubleBackPress();
  const { data, isLoading, isError, error, refetch, isRefetching, fetchNextPage, hasNextPage, isFetchingNextPage } =
    useCampaigns();

  const campaigns = React.useMemo(() => data?.pages.flatMap((page) => page.campaigns) ?? [], [data]);

  return (
    <View style={styles.container}>
      {isLoading ? (
        <LoadingSpinner />
      ) : isError ? (
        <ErrorState message={error instanceof Error ? error.message : undefined} onRetry={() => refetch()} />
      ) : (
        <FlatList
          data={campaigns}
          keyExtractor={(item) => item.id}
          refreshControl={<RefreshControl refreshing={isRefetching} onRefresh={() => refetch()} tintColor={colors.primary} />}
          onEndReachedThreshold={0.4}
          onEndReached={() => {
            if (hasNextPage && !isFetchingNextPage) fetchNextPage();
          }}
          ListFooterComponent={<ListFooterLoader visible={isFetchingNextPage} />}
          ListEmptyComponent={<EmptyState title="No campaigns yet" message="Create one from the CloudVision Web Portal." />}
          renderItem={({ item }) => <CampaignRow campaign={item} />}
        />
      )}

      <View style={styles.footer}>
        <WebPortalButton path="/campaigns/whatsapp" label="Create campaign (Web Portal)" />
      </View>
    </View>
  );
}

function CampaignRow({ campaign }: { campaign: CampaignSummary }) {
  return (
    <Pressable
      style={styles.row}
      onPress={() => router.push(`/(app)/(tabs)/campaigns/${campaign.id}`)}
      testID={`campaign-${campaign.id}`}
    >
      <View style={styles.rowMain}>
        <Text style={styles.rowTitle} numberOfLines={1}>
          {campaign.name}
        </Text>
        <Text style={styles.rowSubtitle} numberOfLines={1}>
          {campaign.groupName} · {campaign.totalRecipients} recipients
        </Text>
      </View>
      <StatusBadge status={campaign.status} />
    </Pressable>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.background },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 14,
    paddingHorizontal: 20,
    borderBottomColor: colors.border,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  rowMain: { flex: 1, marginRight: 12 },
  rowTitle: { color: colors.text, fontSize: 15, fontWeight: '600' },
  rowSubtitle: { color: colors.textMuted, fontSize: 13, marginTop: 2 },
  footer: { padding: 12, borderTopColor: colors.border, borderTopWidth: StyleSheet.hairlineWidth },
});
