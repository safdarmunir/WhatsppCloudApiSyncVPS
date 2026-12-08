import * as React from 'react';
import { Animated, Pressable, StyleSheet, Text, View } from 'react-native';
import type { MessageSummary } from '@cloudvision/shared/messaging';
import { colors } from '../../theme/colors';
import { formatBubbleTime } from '../../lib/chat-dates';
import { MessageStatusTicks } from './MessageStatusTicks';

export function MessageBubble({
  message,
  isNew,
  onRetry,
}: {
  message: MessageSummary;
  /**
   * True only for the single render where this message id first appears —
   * see the seen-id tracking in [conversationId].tsx. Everything else
   * (including the same message re-mounting after FlatList virtualizes it
   * away and back) renders statically, with no entrance animation.
   */
  isNew: boolean;
  /** Only relevant for a FAILED outbound message — retries it in place. */
  onRetry?: (message: MessageSummary) => void;
}) {
  const outbound = message.direction === 'OUTBOUND';
  const failed = outbound && message.status === 'FAILED';

  // Mount-only fade/slide/scale, and only when `isNew` was true at mount —
  // deliberately not in the dependency array: this is a one-time decision
  // made when the bubble first appears, not something that should react to
  // `isNew` flipping to false on a later re-render of this same instance
  // (which is expected — see [conversationId].tsx).
  const [entrance] = React.useState(() => new Animated.Value(isNew ? 0 : 1));
  React.useEffect(() => {
    if (!isNew) return;
    Animated.timing(entrance, { toValue: 1, duration: 200, useNativeDriver: true }).start();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const animatedStyle = {
    opacity: entrance,
    transform: [
      { translateY: entrance.interpolate({ inputRange: [0, 1], outputRange: [6, 0] }) },
      { scale: entrance.interpolate({ inputRange: [0, 1], outputRange: [0.94, 1] }) },
    ],
  };

  return (
    <Animated.View style={[styles.row, outbound ? styles.rowOutbound : styles.rowInbound, animatedStyle]}>
      <View
        style={[
          styles.bubble,
          outbound ? styles.bubbleOutbound : styles.bubbleInbound,
          outbound ? styles.tailOutbound : styles.tailInbound,
        ]}
      >
        <Text style={[styles.text, outbound ? styles.textOutbound : styles.textInbound]}>
          {message.body ?? message.templateName ?? '(no content)'}
        </Text>
        <View style={styles.meta}>
          {failed ? (
            <>
              <Text style={styles.failedText}>Failed to send</Text>
              {onRetry ? (
                <Pressable
                  onPress={() => onRetry(message)}
                  hitSlop={8}
                  accessibilityRole="button"
                  testID={`retry-${message.id}`}
                >
                  <Text style={styles.retryText}>Retry</Text>
                </Pressable>
              ) : null}
            </>
          ) : null}
          <Text style={styles.timeText}>{formatBubbleTime(message.createdAt)}</Text>
          {outbound ? <MessageStatusTicks status={message.status} /> : null}
        </View>
      </View>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', paddingHorizontal: 10 },
  rowOutbound: { justifyContent: 'flex-end' },
  rowInbound: { justifyContent: 'flex-start' },
  bubble: {
    maxWidth: '82%',
    borderRadius: 18,
    paddingHorizontal: 12,
    paddingTop: 8,
    paddingBottom: 7,
    marginVertical: 3,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 1 },
    shadowOpacity: 0.18,
    shadowRadius: 2,
    elevation: 1,
  },
  bubbleOutbound: { backgroundColor: colors.bubbleOutbound },
  bubbleInbound: { backgroundColor: colors.bubbleInbound },
  tailOutbound: { borderTopRightRadius: 4 },
  tailInbound: { borderTopLeftRadius: 4 },
  text: { fontSize: 15.5, lineHeight: 21 },
  textOutbound: { color: colors.bubbleOutboundText },
  textInbound: { color: colors.bubbleInboundText },
  meta: { flexDirection: 'row', alignItems: 'center', alignSelf: 'flex-end', gap: 4, marginTop: 3, marginLeft: 10 },
  timeText: { color: colors.bubbleTimestamp, fontSize: 11 },
  failedText: { color: colors.danger, fontSize: 11 },
  retryText: { color: colors.tickRead, fontSize: 11, fontWeight: '700' },
});
