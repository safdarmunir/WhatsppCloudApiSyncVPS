import * as React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { router, type Href } from 'expo-router';
import { useExitOnDoubleBackPress } from '../../../../src/hooks';
import { colors } from '../../../../src/theme/colors';

const MENU_ITEMS: { href: Href; label: string; icon: React.ComponentProps<typeof Ionicons>['name'] }[] = [
  { href: '/(app)/(tabs)/more/groups', label: 'Groups', icon: 'albums-outline' },
  { href: '/(app)/(tabs)/more/templates', label: 'Templates', icon: 'document-text-outline' },
  { href: '/(app)/(tabs)/more/whatsapp-connection', label: 'WhatsApp Connection', icon: 'logo-whatsapp' },
  { href: '/(app)/(tabs)/more/profile', label: 'Profile', icon: 'person-circle-outline' },
];

export default function MoreMenuScreen() {
  useExitOnDoubleBackPress();

  return (
    <View style={styles.container}>
      {MENU_ITEMS.map((item) => (
        <Pressable
          key={item.label}
          style={({ pressed }) => [styles.row, pressed && styles.rowPressed]}
          onPress={() => router.push(item.href)}
          testID={`more-${item.label}`}
        >
          <Ionicons name={item.icon} size={22} color={colors.text} />
          <Text style={styles.label}>{item.label}</Text>
          <Ionicons name="chevron-forward" size={18} color={colors.textMuted} />
        </Pressable>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.background, paddingTop: 8 },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 14,
    paddingVertical: 16,
    paddingHorizontal: 20,
    borderBottomColor: colors.border,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  rowPressed: { backgroundColor: colors.surfaceAlt },
  label: { flex: 1, color: colors.text, fontSize: 15, fontWeight: '500' },
});
