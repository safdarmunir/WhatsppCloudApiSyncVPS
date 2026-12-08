import * as React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { useNetworkStatus } from '../hooks/useNetworkStatus';
import { colors } from '../theme/colors';

export function OfflineBanner() {
  const { isOffline } = useNetworkStatus();
  if (!isOffline) return null;

  return (
    <View style={styles.container} testID="offline-banner">
      <Text style={styles.text}>You&apos;re offline — showing the last data we had.</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { backgroundColor: colors.warning, paddingVertical: 6, paddingHorizontal: 12 },
  text: { color: '#1A1300', fontSize: 12, fontWeight: '600', textAlign: 'center' },
});
