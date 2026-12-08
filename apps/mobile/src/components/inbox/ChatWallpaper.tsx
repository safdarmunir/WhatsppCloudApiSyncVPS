import * as React from 'react';
import { StyleSheet, View, useWindowDimensions } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { colors } from '../../theme/colors';

const CELL = 56;
const GLYPH_SIZE = 20;
const GLYPHS: React.ComponentProps<typeof Ionicons>['name'][] = [
  'chatbubble-outline',
  'happy-outline',
  'musical-notes-outline',
  'call-outline',
  'leaf-outline',
];

/**
 * Subtle dark patterned background behind the chat thread, evoking
 * WhatsApp's doodle wallpaper without reproducing any of its actual
 * artwork/branding — a low-opacity, non-interactive grid of generic icon
 * glyphs, generated locally rather than pulled in as an image asset.
 * Computed once per screen size (not per message), so it costs nothing on
 * re-render.
 */
export function ChatWallpaper() {
  const { width, height } = useWindowDimensions();

  const glyphs = React.useMemo(() => {
    const cols = Math.ceil(width / CELL) + 1;
    const rows = Math.ceil(height / CELL) + 1;
    const items: { key: string; x: number; y: number; name: (typeof GLYPHS)[number] }[] = [];
    for (let row = 0; row < rows; row += 1) {
      const rowOffset = row % 2 === 0 ? 0 : CELL / 2;
      for (let col = 0; col < cols; col += 1) {
        items.push({
          key: `${row}-${col}`,
          x: col * CELL + rowOffset,
          y: row * CELL,
          name: GLYPHS[(row * cols + col) % GLYPHS.length]!,
        });
      }
    }
    return items;
  }, [width, height]);

  return (
    <View style={StyleSheet.absoluteFill} pointerEvents="none" testID="chat-wallpaper">
      {glyphs.map((glyph) => (
        <Ionicons
          key={glyph.key}
          name={glyph.name}
          size={GLYPH_SIZE}
          color={colors.chatWallpaperGlyph}
          style={[styles.glyph, { left: glyph.x, top: glyph.y }]}
        />
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  glyph: { position: 'absolute', opacity: 0.035 },
});
