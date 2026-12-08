import * as React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import type { ComponentProps } from 'react';
import { colors } from '../theme/colors';

export function EmptyState({
  title,
  message,
  action,
  icon,
}: {
  title: string;
  message?: string;
  action?: React.ReactNode;
  /** Optional Ionicons glyph shown above the title. Existing callers that omit it render exactly as before. */
  icon?: ComponentProps<typeof Ionicons>['name'];
}) {
  return (
    <View style={styles.container} testID="empty-state">
      {icon ? <Ionicons name={icon} size={40} color={colors.textMuted} style={styles.icon} /> : null}
      <Text style={styles.title}>{title}</Text>
      {message ? <Text style={styles.message}>{message}</Text> : null}
      {action}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 32, gap: 8 },
  icon: { marginBottom: 4, opacity: 0.7 },
  title: { color: colors.text, fontSize: 16, fontWeight: '600', textAlign: 'center' },
  message: { color: colors.textMuted, fontSize: 14, textAlign: 'center', marginBottom: 8 },
});
