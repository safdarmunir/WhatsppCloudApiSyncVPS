import * as React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { colors, statusColors } from '../theme/colors';

export function StatusBadge({ status }: { status: string }) {
  const dotColor = statusColors[status] ?? colors.textMuted;
  return (
    <View style={styles.container}>
      <View style={[styles.dot, { backgroundColor: dotColor }]} />
      <Text style={styles.label}>{formatStatus(status)}</Text>
    </View>
  );
}

function formatStatus(status: string): string {
  return status
    .toLowerCase()
    .split('_')
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}

const styles = StyleSheet.create({
  container: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  dot: { width: 8, height: 8, borderRadius: 4 },
  label: { color: colors.textMuted, fontSize: 13, fontWeight: '500' },
});
