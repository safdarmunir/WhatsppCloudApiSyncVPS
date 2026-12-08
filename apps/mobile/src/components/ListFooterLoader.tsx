import * as React from 'react';
import { ActivityIndicator, StyleSheet, View } from 'react-native';
import { colors } from '../theme/colors';

/** FlatList ListFooterComponent for "load next page" spinners — renders nothing when not loading, so it never adds empty bottom padding. */
export function ListFooterLoader({ visible }: { visible: boolean }) {
  if (!visible) return null;
  return (
    <View style={styles.container}>
      <ActivityIndicator color={colors.primary} />
    </View>
  );
}

const styles = StyleSheet.create({
  container: { paddingVertical: 16, alignItems: 'center' },
});
