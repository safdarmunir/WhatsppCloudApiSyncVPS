import * as React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { avatarPalette, colors } from '../../theme/colors';

function hashToIndex(seed: string, length: number): number {
  let hash = 0;
  for (let i = 0; i < seed.length; i += 1) {
    hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  }
  return hash % length;
}

function initialsFor(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '#';
  if (parts.length === 1) return parts[0]!.slice(0, 2).toUpperCase();
  return `${parts[0]![0]}${parts[parts.length - 1]![0]}`.toUpperCase();
}

export function Avatar({ label, seed, size = 48 }: { label: string; seed: string; size?: number }) {
  const backgroundColor = avatarPalette[hashToIndex(seed, avatarPalette.length)];
  const dimensionStyle = { width: size, height: size, borderRadius: size / 2 };
  return (
    <View style={[styles.container, dimensionStyle, { backgroundColor }]}>
      <Text style={[styles.text, { fontSize: size * 0.38 }]}>{initialsFor(label)}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { alignItems: 'center', justifyContent: 'center' },
  text: { color: colors.primaryText, fontWeight: '700' },
});
