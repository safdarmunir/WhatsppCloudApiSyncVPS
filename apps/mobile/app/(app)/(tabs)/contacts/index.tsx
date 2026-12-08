import * as React from 'react';
import { FlatList, RefreshControl, StyleSheet, Text, TextInput, View } from 'react-native';
import type { ContactSummary } from '@cloudvision/shared/messaging';
import { useContacts, useDebouncedValue, useExitOnDoubleBackPress } from '../../../../src/hooks';
import { EmptyState, ErrorState, ListFooterLoader, LoadingSpinner, WebPortalButton } from '../../../../src/components';
import { colors } from '../../../../src/theme/colors';

export default function ContactsScreen() {
  useExitOnDoubleBackPress();
  const [searchInput, setSearchInput] = React.useState('');
  const search = useDebouncedValue(searchInput);

  const { data, isLoading, isError, error, refetch, isRefetching, fetchNextPage, hasNextPage, isFetchingNextPage } =
    useContacts(search);

  const contacts = React.useMemo(() => data?.pages.flatMap((page) => page.contacts) ?? [], [data]);

  return (
    <View style={styles.container}>
      <View style={styles.searchRow}>
        <TextInput
          style={styles.searchInput}
          value={searchInput}
          onChangeText={setSearchInput}
          placeholder="Search contacts…"
          placeholderTextColor={colors.textMuted}
          autoCapitalize="none"
          testID="contacts-search"
        />
      </View>

      {isLoading ? (
        <LoadingSpinner />
      ) : isError ? (
        <ErrorState message={error instanceof Error ? error.message : undefined} onRetry={() => refetch()} />
      ) : (
        <FlatList
          testID="contacts-list"
          data={contacts}
          keyExtractor={(item) => item.id}
          refreshControl={<RefreshControl refreshing={isRefetching} onRefresh={() => refetch()} tintColor={colors.primary} />}
          onEndReachedThreshold={0.4}
          onEndReached={() => {
            if (hasNextPage && !isFetchingNextPage) fetchNextPage();
          }}
          ListFooterComponent={<ListFooterLoader visible={isFetchingNextPage} />}
          ListEmptyComponent={
            <EmptyState
              title={search ? 'No contacts match your search' : 'No contacts yet'}
              message={search ? undefined : 'Import contacts from the CloudVision Web Portal.'}
            />
          }
          renderItem={({ item }) => <ContactRow contact={item} />}
        />
      )}

      <View style={styles.footer}>
        <WebPortalButton path="/contacts/import" label="Import contacts (Web Portal)" />
      </View>
    </View>
  );
}

function ContactRow({ contact }: { contact: ContactSummary }) {
  return (
    <View style={styles.row} testID={`contact-${contact.id}`}>
      <Text style={styles.rowTitle} numberOfLines={1}>
        {contact.displayName ?? contact.waId}
      </Text>
      <Text style={styles.rowSubtitle} numberOfLines={1}>
        {contact.waId}
        {contact.companyName ? ` · ${contact.companyName}` : ''}
      </Text>
      {contact.tags.length > 0 ? (
        <Text style={styles.rowTags} numberOfLines={1}>
          {contact.tags.join(', ')}
        </Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.background },
  searchRow: { padding: 12 },
  searchInput: {
    backgroundColor: colors.surface,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: 14,
    paddingVertical: 10,
    color: colors.text,
  },
  row: {
    paddingVertical: 12,
    paddingHorizontal: 20,
    borderBottomColor: colors.border,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  rowTitle: { color: colors.text, fontSize: 15, fontWeight: '600' },
  rowSubtitle: { color: colors.textMuted, fontSize: 13, marginTop: 2 },
  rowTags: { color: colors.info, fontSize: 12, marginTop: 4 },
  footer: { padding: 12, borderTopColor: colors.border, borderTopWidth: StyleSheet.hairlineWidth },
});
