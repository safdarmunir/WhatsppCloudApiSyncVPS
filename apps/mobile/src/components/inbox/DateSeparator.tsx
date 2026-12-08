import * as React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { colors } from '../../theme/colors';

export function DateSeparator({ label }: { label: string }) {
  return (
    <View style={styles.row}>
      <View style={styles.pill}>
        <Text style={styles.text}>{label}</Text>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  row: { alignItems: 'center', marginVertical: 10 },
  pill: {
    backgroundColor: colors.dateSeparatorBg,
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 5,
  },
  text: { color: colors.textMuted, fontSize: 12, fontWeight: '600' },
});
