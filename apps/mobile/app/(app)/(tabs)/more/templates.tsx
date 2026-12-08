import * as React from 'react';
import { FlatList, RefreshControl, StyleSheet, Text, View } from 'react-native';
import type { TemplateSummary } from '@cloudvision/shared/messaging';
import { useQueryClient } from '@tanstack/react-query';
import { useTemplates } from '../../../../src/hooks/useTemplates';
import { EmptyState, ErrorState, LoadingSpinner, StatusBadge, WebPortalButton } from '../../../../src/components';
import { colors } from '../../../../src/theme/colors';

export default function TemplatesScreen() {
  const { data, isLoading, isError, error, refetch, isRefetching } = useTemplates();
  const queryClient = useQueryClient();

  const handleRefresh = React.useCallback(async () => {
    // Re-syncs status from Meta for every visible template rather than just
    // re-reading our own DB — matches what pull-to-refresh implies here.
    await refetch();
    queryClient.invalidateQueries({ queryKey: ['templates'] });
  }, [refetch, queryClient]);

  if (isLoading) return <LoadingSpinner />;
  if (isError) {
    return <ErrorState message={error instanceof Error ? error.message : undefined} onRetry={() => refetch()} />;
  }

  return (
    <View style={styles.container}>
      <FlatList
        data={data ?? []}
        keyExtractor={(item) => item.id}
        refreshControl={<RefreshControl refreshing={isRefetching} onRefresh={handleRefresh} tintColor={colors.primary} />}
        ListEmptyComponent={<EmptyState title="No templates yet" message="Create one from the CloudVision Web Portal." />}
        renderItem={({ item }) => <TemplateRow template={item} />}
      />
      <View style={styles.footer}>
        <WebPortalButton path="/templates/new" label="Create template (Web Portal)" />
      </View>
    </View>
  );
}

function TemplateRow({ template }: { template: TemplateSummary }) {
  return (
    <View style={styles.row} testID={`template-${template.id}`}>
      <View style={styles.rowMain}>
        <Text style={styles.rowTitle} numberOfLines={1}>
          {template.name}
        </Text>
        <Text style={styles.rowSubtitle}>
          {template.language} · {template.category ?? 'Uncategorized'}
        </Text>
        {template.statusReason ? (
          <Text style={styles.rowReason} numberOfLines={2}>
            {template.statusReason}
          </Text>
        ) : null}
      </View>
      <StatusBadge status={template.status} />
    </View>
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
  rowReason: { color: colors.danger, fontSize: 12, marginTop: 4 },
  footer: { padding: 12, borderTopColor: colors.border, borderTopWidth: StyleSheet.hairlineWidth },
});
