import * as React from 'react';
import { Pressable, StyleSheet, Text, View, type LayoutChangeEvent } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Ionicons } from '@expo/vector-icons';
import { router } from 'expo-router';
import { colors } from '../../theme/colors';
import { Avatar } from './Avatar';

/**
 * WhatsApp-style conversation header: back button, avatar, contact name,
 * and a phone-number subline. There's no presence/last-seen data anywhere
 * in ConversationSummary/ContactSummary — Meta's Cloud API doesn't expose
 * it and this backend doesn't track it — so the subline always falls back
 * to the phone number, the one thing that's always available.
 */
export function ConversationHeader({
  displayName,
  phoneNumber,
  seed,
  onHeightChange,
}: {
  displayName: string | null;
  phoneNumber: string | null;
  seed: string;
  /**
   * Reports this header's actual rendered height (incl. the safe-area top
   * inset) back to the screen, so it can feed KeyboardAvoidingView an exact
   * `keyboardVerticalOffset` instead of a guessed constant — this header is
   * mounted by the navigator via `Stack.Screen options={{ header }}`, not as
   * a normal child, so measuring it here and reporting up is the only way
   * the screen can know its real height.
   */
  onHeightChange?: (height: number) => void;
}) {
  const insets = useSafeAreaInsets();

  const handleLayout = React.useCallback(
    (event: LayoutChangeEvent) => {
      onHeightChange?.(event.nativeEvent.layout.height);
    },
    [onHeightChange],
  );

  return (
    <View style={[styles.container, { paddingTop: insets.top }]} onLayout={handleLayout}>
      <View style={styles.row}>
        <Pressable
          onPress={() => router.back()}
          hitSlop={10}
          accessibilityRole="button"
          testID="conversation-back"
          style={styles.backButton}
        >
          <Ionicons name="chevron-back" size={26} color={colors.text} />
        </Pressable>

        {displayName ? <Avatar label={displayName} seed={seed} size={38} /> : <View style={styles.avatarPlaceholder} />}

        <View style={styles.titles}>
          <Text style={styles.name} numberOfLines={1}>
            {displayName ?? 'Conversation'}
          </Text>
          {phoneNumber ? (
            <Text style={styles.subtitle} numberOfLines={1}>
              {phoneNumber}
            </Text>
          ) : null}
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    backgroundColor: colors.surface,
    borderBottomColor: colors.border,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 8,
    paddingVertical: 10,
    minHeight: 52,
  },
  backButton: { padding: 4 },
  avatarPlaceholder: { width: 38, height: 38, borderRadius: 19, backgroundColor: colors.surfaceAlt },
  titles: { flex: 1, gap: 1 },
  name: { color: colors.text, fontSize: 17, fontWeight: '700' },
  subtitle: { color: colors.textMuted, fontSize: 12 },
});
