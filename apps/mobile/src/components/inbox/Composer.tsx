import * as React from 'react';
import { ActivityIndicator, Alert, Animated, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { colors } from '../../theme/colors';

const QUICK_EMOJIS = ['😀', '😂', '😍', '👍', '🙏', '😢', '🔥', '🎉', '❤️', '😅', '🤔', '👏'];
const ACTION_BUTTON_SIZE = 48;

function notifyUnsupported(feature: string) {
  Alert.alert(`${feature} coming soon`, `Sending ${feature.toLowerCase()} isn't supported yet.`);
}

export function Composer({
  value,
  onChangeText,
  onSend,
  editable,
  // Optimistic sends resolve locally the instant you tap Send (see
  // useSendReply), so there's no longer a meaningful single "is a send in
  // flight" state to block the composer on — each message tracks its own
  // sending/sent/failed status independently. `sending` stays as an escape
  // hatch for a genuinely blocking case (there isn't one today) rather than
  // being wired to the mutation's isPending.
  sending = false,
  placeholder,
}: {
  value: string;
  onChangeText: (text: string) => void;
  onSend: () => void;
  editable: boolean;
  sending?: boolean;
  placeholder: string;
}) {
  const [showEmojiTray, setShowEmojiTray] = React.useState(false);
  const hasDraft = value.trim().length > 0;
  const actionDisabled = !editable || sending;

  // Cross-fades the mic/send glyphs instead of swapping instantly, so
  // typing the first character (or clearing the draft) reads as one
  // continuous motion rather than an icon flip.
  const [sendProgress] = React.useState(() => new Animated.Value(hasDraft ? 1 : 0));
  React.useEffect(() => {
    Animated.spring(sendProgress, { toValue: hasDraft ? 1 : 0, useNativeDriver: true, friction: 7, tension: 70 }).start();
  }, [hasDraft, sendProgress]);

  const handleActionPress = React.useCallback(() => {
    if (hasDraft) {
      onSend();
      return;
    }
    notifyUnsupported('Voice messages');
  }, [hasDraft, onSend]);

  return (
    <View>
      {showEmojiTray ? (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          style={styles.emojiTray}
          contentContainerStyle={styles.emojiTrayContent}
          testID="emoji-tray"
        >
          {QUICK_EMOJIS.map((emoji) => (
            <Pressable
              key={emoji}
              onPress={() => onChangeText(`${value}${emoji}`)}
              style={({ pressed }) => [styles.emojiButton, pressed && styles.emojiButtonPressed]}
            >
              <Text style={styles.emojiText}>{emoji}</Text>
            </Pressable>
          ))}
        </ScrollView>
      ) : null}

      <View style={styles.composer}>
        <Pressable
          onPress={() => setShowEmojiTray((v) => !v)}
          accessibilityRole="button"
          testID="composer-emoji-toggle"
          hitSlop={8}
          style={styles.iconButton}
        >
          <Ionicons name={showEmojiTray ? 'close-outline' : 'happy-outline'} size={24} color={colors.textMuted} />
        </Pressable>

        <View style={styles.inputPill}>
          <TextInput
            style={styles.input}
            value={value}
            onChangeText={onChangeText}
            placeholder={placeholder}
            placeholderTextColor={colors.textMuted}
            editable={editable}
            multiline
            testID="reply-input"
          />
          <Pressable
            onPress={() => notifyUnsupported('Documents')}
            accessibilityRole="button"
            testID="composer-attach"
            hitSlop={8}
            style={styles.iconButton}
          >
            <Ionicons name="attach-outline" size={22} color={colors.textMuted} />
          </Pressable>
          <Pressable
            onPress={() => notifyUnsupported('Photos')}
            accessibilityRole="button"
            testID="composer-camera"
            hitSlop={8}
            style={styles.iconButton}
          >
            <Ionicons name="camera-outline" size={22} color={colors.textMuted} />
          </Pressable>
        </View>

        <Pressable
          style={({ pressed }) => [
            styles.actionButton,
            actionDisabled && styles.actionButtonDisabled,
            pressed && styles.actionButtonPressed,
          ]}
          onPress={handleActionPress}
          disabled={actionDisabled}
          accessibilityRole="button"
          testID="send-reply"
        >
          {sending ? (
            <ActivityIndicator size="small" color={colors.primaryText} />
          ) : (
            <View style={styles.actionIconStack}>
              <Animated.View
                style={[
                  styles.actionIcon,
                  {
                    opacity: sendProgress.interpolate({ inputRange: [0, 1], outputRange: [1, 0] }),
                    transform: [
                      { scale: sendProgress.interpolate({ inputRange: [0, 1], outputRange: [1, 0.5] }) },
                      { rotate: sendProgress.interpolate({ inputRange: [0, 1], outputRange: ['0deg', '45deg'] }) },
                    ],
                  },
                ]}
              >
                <Ionicons name="mic" size={21} color={colors.primaryText} />
              </Animated.View>
              <Animated.View
                style={[
                  styles.actionIcon,
                  {
                    opacity: sendProgress,
                    transform: [
                      { scale: sendProgress.interpolate({ inputRange: [0, 1], outputRange: [0.5, 1] }) },
                      { rotate: sendProgress.interpolate({ inputRange: [0, 1], outputRange: ['-45deg', '0deg'] }) },
                    ],
                  },
                ]}
              >
                <Ionicons name="send" size={19} color={colors.primaryText} />
              </Animated.View>
            </View>
          )}
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  emojiTray: {
    backgroundColor: colors.composerBg,
    paddingVertical: 8,
  },
  emojiTrayContent: { paddingHorizontal: 8, gap: 2 },
  emojiButton: { paddingHorizontal: 9, paddingVertical: 6, borderRadius: 12, justifyContent: 'center' },
  emojiButtonPressed: { backgroundColor: colors.composerInputBg },
  emojiText: { fontSize: 26 },
  composer: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    gap: 6,
    paddingHorizontal: 6,
    paddingVertical: 8,
    backgroundColor: colors.composerBg,
  },
  iconButton: { padding: 6, justifyContent: 'center', alignItems: 'center' },
  inputPill: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'flex-end',
    gap: 2,
    backgroundColor: colors.composerInputBg,
    borderRadius: 26,
    paddingLeft: 16,
    paddingRight: 6,
    paddingVertical: 6,
    minHeight: 48,
  },
  input: {
    flex: 1,
    color: colors.text,
    fontSize: 15.5,
    maxHeight: 140,
    paddingVertical: 8,
  },
  actionButton: {
    width: ACTION_BUTTON_SIZE,
    height: ACTION_BUTTON_SIZE,
    borderRadius: ACTION_BUTTON_SIZE / 2,
    backgroundColor: colors.fabGreen,
    alignItems: 'center',
    justifyContent: 'center',
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.25,
    shadowRadius: 3,
    elevation: 2,
  },
  actionButtonPressed: { opacity: 0.85 },
  actionButtonDisabled: { opacity: 0.5 },
  actionIconStack: { width: 21, height: 21, alignItems: 'center', justifyContent: 'center' },
  actionIcon: { position: 'absolute' },
});
