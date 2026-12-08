import * as React from 'react';
import { FlatList, Pressable, RefreshControl, StyleSheet, Text, View } from 'react-native';
import { router } from 'expo-router';
import type { ConversationSummary } from '@cloudvision/shared/messaging';
import { useConversations, useExitOnDoubleBackPress, useReadMarkers } from '../../../../src/hooks';
import { EmptyState, ErrorState, ListFooterLoader } from '../../../../src/components';
import { Avatar, InboxListSkeleton } from '../../../../src/components/inbox';
import { colors } from '../../../../src/theme/colors';
import { formatListTimestamp } from '../../../../src/lib/chat-dates';
import { withReadOverlay } from '../../../../src/lib/read-overlay';

const PAGE_SIZE = 20;

export default function InboxListScreen() {
  useExitOnDoubleBackPress();
  const { data, isLoading, isError, error, refetch, isRefetching } = useConversations();
  const { readMarkers } = useReadMarkers();
  // The API has no server-side pagination on this route (see
  // src/api/endpoints/inbox.ts) — the full list is always fetched, and this
  // windows it client-side into pages so the list still behaves (and feels)
  // paginated rather than rendering hundreds of rows at once.
  const [visibleCount, setVisibleCount] = React.useState(PAGE_SIZE);

  // unreadCount is server-reported and never reset by the backend (there's
  // no mark-as-read endpoint) — this overlay clears it for conversations
  // this device has already opened, until a genuinely new message arrives.
  // See src/hooks/useReadMarkers.ts.
  const conversations = React.useMemo(() => withReadOverlay(data ?? [], readMarkers), [data, readMarkers]);
  const visible = conversations.slice(0, visibleCount);
  const hasMore = visibleCount < conversations.length;

  if (isLoading) return <InboxListSkeleton />;
  if (isError) {
    return <ErrorState message={error instanceof Error ? error.message : undefined} onRetry={() => refetch()} />;
  }

  return (
    <FlatList
      style={styles.container}
      data={visible}
      keyExtractor={(item) => item.id}
      refreshControl={<RefreshControl refreshing={isRefetching} onRefresh={() => refetch()} tintColor={colors.primary} />}
      onEndReachedThreshold={0.4}
      onEndReached={() => setVisibleCount((count) => Math.min(count + PAGE_SIZE, conversations.length))}
      ListFooterComponent={<ListFooterLoader visible={hasMore} />}
      ListEmptyComponent={
        <EmptyState
          icon="chatbubbles-outline"
          title="No conversations yet"
          message="New WhatsApp conversations will show up here."
        />
      }
      renderItem={({ item }) => <ConversationRow conversation={item} />}
    />
  );
}

function ConversationRow({ conversation }: { conversation: ConversationSummary }) {
  const displayName = conversation.contactDisplayName ?? conversation.contactWaId;
  const timestamp = conversation.lastMessageAt ?? conversation.createdAt;
  const unread = conversation.unreadCount > 0;

  return (
    <Pressable
      style={({ pressed }) => [styles.row, pressed && styles.rowPressed]}
      onPress={() => router.push(`/(app)/(tabs)/inbox/${conversation.id}`)}
      testID={`conversation-${conversation.id}`}
    >
      <Avatar label={displayName} seed={conversation.id} size={56} />
      <View style={styles.rowMain}>
        <View style={styles.rowTop}>
          <Text style={[styles.rowTitle, unread && styles.rowTitleUnread]} numberOfLines={1}>
            {displayName}
          </Text>
          <Text style={[styles.rowTimestamp, unread && styles.rowTimestampUnread]}>
            {formatListTimestamp(timestamp)}
          </Text>
        </View>
        <View style={styles.rowBottom}>
          <Text style={styles.rowSubtitle} numberOfLines={1}>
            {conversation.contactWaId}
          </Text>
          {unread ? (
            <View style={styles.unreadBadge}>
              <Text style={styles.unreadText}>{conversation.unreadCount > 99 ? '99+' : conversation.unreadCount}</Text>
            </View>
          ) : null}
        </View>
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.background },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 14,
    paddingVertical: 13,
    paddingHorizontal: 16,
    borderBottomColor: colors.border,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  rowPressed: { backgroundColor: colors.surfaceAlt },
  rowMain: { flex: 1, gap: 5 },
  rowTop: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  rowBottom: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  rowTitle: { color: colors.text, fontSize: 16.5, fontWeight: '600', flexShrink: 1, letterSpacing: 0.1 },
  rowTitleUnread: { fontWeight: '700' },
  rowTimestamp: { color: colors.textMuted, fontSize: 12, flexShrink: 0 },
  rowTimestampUnread: { color: colors.fabGreen, fontWeight: '700' },
  rowSubtitle: { color: colors.textMuted, fontSize: 13.5, flexShrink: 1 },
  unreadBadge: {
    backgroundColor: colors.fabGreen,
    borderRadius: 11,
    minWidth: 22,
    height: 22,
    paddingHorizontal: 7,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  unreadText: { color: colors.primaryText, fontSize: 11.5, fontWeight: '700' },
});
