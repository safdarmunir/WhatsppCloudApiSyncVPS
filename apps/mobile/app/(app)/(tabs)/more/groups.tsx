import * as React from 'react';
import { FlatList, RefreshControl, StyleSheet, Text, View } from 'react-native';
import type { GroupSummary } from '@cloudvision/shared/groups';
import { useGroups } from '../../../../src/hooks';
import { EmptyState, ErrorState, LoadingSpinner } from '../../../../src/components';
import { colors } from '../../../../src/theme/colors';

export default function GroupsScreen() {
  const { data, isLoading, isError, error, refetch, isRefetching } = useGroups();

  if (isLoading) return <LoadingSpinner />;
  if (isError) {
    return <ErrorState message={error instanceof Error ? error.message : undefined} onRetry={() => refetch()} />;
  }

  return (
    <FlatList
      style={styles.container}
      data={data ?? []}
      keyExtractor={(item) => item.id}
      refreshControl={<RefreshControl refreshing={isRefetching} onRefresh={() => refetch()} tintColor={colors.primary} />}
      ListEmptyComponent={<EmptyState title="No groups yet" message="Import contacts from the Web Portal to create your first group." />}
      renderItem={({ item }) => <GroupRow group={item} />}
    />
  );
}

function GroupRow({ group }: { group: GroupSummary }) {
  return (
    <View style={styles.row} testID={`group-${group.id}`}>
      <Text style={styles.rowTitle}>{group.name}</Text>
      {group.description ? <Text style={styles.rowSubtitle}>{group.description}</Text> : null}
      <Text style={styles.rowCount}>{group.contactCount} contacts</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.background },
  row: {
    paddingVertical: 14,
    paddingHorizontal: 20,
    borderBottomColor: colors.border,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  rowTitle: { color: colors.text, fontSize: 15, fontWeight: '600' },
  rowSubtitle: { color: colors.textMuted, fontSize: 13, marginTop: 2 },
  rowCount: { color: colors.info, fontSize: 12, marginTop: 4 },
});
