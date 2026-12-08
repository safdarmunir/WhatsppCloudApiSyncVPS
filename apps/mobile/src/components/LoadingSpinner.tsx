import * as React from 'react';
import { ActivityIndicator, StyleSheet, View } from 'react-native';
import { colors } from '../theme/colors';

export function LoadingSpinner({ fullScreen = true }: { fullScreen?: boolean }) {
  return (
    <View style={fullScreen ? styles.fullScreen : styles.inline} testID="loading-spinner">
      <ActivityIndicator color={colors.primary} size="large" />
    </View>
  );
}

const styles = StyleSheet.create({
  fullScreen: { flex: 1, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.background },
  inline: { paddingVertical: 24, alignItems: 'center', justifyContent: 'center' },
});
