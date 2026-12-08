import * as React from 'react';
import { Animated, StyleSheet, View, type ViewStyle } from 'react-native';
import { colors } from '../../theme/colors';

/** Pulsing placeholder block — used to build skeleton rows without pulling in a new dependency. */
function SkeletonBlock({ style }: { style?: ViewStyle | ViewStyle[] }) {
  const [opacity] = React.useState(() => new Animated.Value(0.35));

  React.useEffect(() => {
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(opacity, { toValue: 0.85, duration: 650, useNativeDriver: true }),
        Animated.timing(opacity, { toValue: 0.35, duration: 650, useNativeDriver: true }),
      ]),
    );
    loop.start();
    return () => loop.stop();
  }, [opacity]);

  return <Animated.View style={[styles.block, style, { opacity }]} />;
}

export function InboxRowSkeleton() {
  return (
    <View style={styles.row} testID="inbox-row-skeleton">
      <SkeletonBlock style={styles.avatar} />
      <View style={styles.rowMain}>
        <SkeletonBlock style={styles.titleLine} />
        <SkeletonBlock style={styles.subtitleLine} />
      </View>
    </View>
  );
}

export function InboxListSkeleton({ count = 8 }: { count?: number }) {
  return (
    <View testID="inbox-list-skeleton">
      {Array.from({ length: count }).map((_, index) => (
        <InboxRowSkeleton key={index} />
      ))}
    </View>
  );
}

export function ChatSkeleton() {
  const widths = [120, 180, 90, 150, 200, 110];
  return (
    <View style={styles.chatContainer} testID="chat-skeleton">
      {widths.map((width, index) => (
        <View key={index} style={[styles.chatRow, index % 2 === 0 ? styles.chatRowLeft : styles.chatRowRight]}>
          <SkeletonBlock style={{ width, height: 36, borderRadius: 16 }} />
        </View>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  block: { backgroundColor: colors.surfaceAlt, borderRadius: 6 },
  row: { flexDirection: 'row', alignItems: 'center', paddingVertical: 13, paddingHorizontal: 16, gap: 14 },
  avatar: { width: 56, height: 56, borderRadius: 28 },
  rowMain: { flex: 1, gap: 8 },
  titleLine: { height: 14, width: '55%' },
  subtitleLine: { height: 12, width: '35%' },
  chatContainer: { flex: 1, padding: 16, gap: 10, justifyContent: 'flex-end' },
  chatRow: { flexDirection: 'row' },
  chatRowLeft: { justifyContent: 'flex-start' },
  chatRowRight: { justifyContent: 'flex-end' },
});
