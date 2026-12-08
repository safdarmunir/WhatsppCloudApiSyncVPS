import * as React from 'react';
import { FlatList, Pressable, RefreshControl, StyleSheet, Text, View } from 'react-native';
import { router } from 'expo-router';
import type { WorkspaceSummary } from '@cloudvision/shared/tenant';
import { useAuth } from '../../src/auth/auth-context';
import { EmptyState } from '../../src/components';
import { colors } from '../../src/theme/colors';

export default function SelectWorkspaceScreen() {
  const { workspaces, selectWorkspace, refreshWorkspaces, logout } = useAuth();
  const [refreshing, setRefreshing] = React.useState(false);
  const [selectingId, setSelectingId] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);

  const handleRefresh = React.useCallback(async () => {
    setRefreshing(true);
    try {
      await refreshWorkspaces();
    } finally {
      setRefreshing(false);
    }
  }, [refreshWorkspaces]);

  const handleSelect = React.useCallback(
    async (workspace: WorkspaceSummary) => {
      setError(null);
      setSelectingId(workspace.companyId);
      try {
        await selectWorkspace(workspace.organizationId, workspace.companyId);
        router.replace('/');
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Unable to select that workspace.');
      } finally {
        setSelectingId(null);
      }
    },
    [selectWorkspace],
  );

  return (
    <View style={styles.container}>
      <Text style={styles.title}>Choose a workspace</Text>
      <Text style={styles.subtitle}>You have access to more than one CloudVision workspace.</Text>
      {error ? <Text style={styles.error}>{error}</Text> : null}

      <FlatList
        data={workspaces}
        keyExtractor={(item) => item.companyId}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={handleRefresh} tintColor={colors.primary} />}
        ListEmptyComponent={<EmptyState title="No workspaces found" message="Pull to refresh, or contact your admin." />}
        renderItem={({ item }) => (
          <Pressable
            style={styles.card}
            onPress={() => handleSelect(item)}
            disabled={selectingId !== null}
            testID={`workspace-${item.companyId}`}
          >
            <Text style={styles.cardTitle}>{item.companyName}</Text>
            <Text style={styles.cardSubtitle}>
              {item.organizationName} · {item.role.replaceAll('_', ' ')}
            </Text>
            {selectingId === item.companyId ? <Text style={styles.cardStatus}>Selecting…</Text> : null}
          </Pressable>
        )}
      />

      <Pressable onPress={() => logout()} style={styles.logout} accessibilityRole="button">
        <Text style={styles.logoutText}>Sign out</Text>
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.background, padding: 20, paddingTop: 64 },
  title: { color: colors.text, fontSize: 22, fontWeight: '700' },
  subtitle: { color: colors.textMuted, fontSize: 14, marginTop: 4, marginBottom: 16 },
  error: { color: colors.danger, marginBottom: 12 },
  card: {
    backgroundColor: colors.surface,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: 10,
    padding: 16,
    marginBottom: 12,
  },
  cardTitle: { color: colors.text, fontSize: 16, fontWeight: '600' },
  cardSubtitle: { color: colors.textMuted, fontSize: 13, marginTop: 2 },
  cardStatus: { color: colors.primary, fontSize: 12, marginTop: 6 },
  logout: { alignItems: 'center', paddingVertical: 16 },
  logoutText: { color: colors.danger, fontWeight: '600' },
});
