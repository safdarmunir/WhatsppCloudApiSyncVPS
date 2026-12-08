import * as React from 'react';
import { Pressable, StyleSheet, Text } from 'react-native';
import * as WebBrowser from 'expo-web-browser';
import { WEB_BASE_URL } from '../lib/env';
import { colors } from '../theme/colors';

export { WEB_BASE_URL };

/**
 * Every Phase 1 web-only action (Meta Embedded Signup, template
 * create/submit, CSV/XLSX contact import, campaign create/edit, Super Admin,
 * plan administration) hands off to the web portal through this one
 * component, opened in the system browser — never a WebView.
 */
export function WebPortalButton({ path, label = 'Open CloudVision Web Portal' }: { path: string; label?: string }) {
  const handlePress = React.useCallback(() => {
    WebBrowser.openBrowserAsync(`${WEB_BASE_URL}${path}`);
  }, [path]);

  return (
    <Pressable style={styles.button} onPress={handlePress} accessibilityRole="button">
      <Text style={styles.text}>{label}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  button: {
    backgroundColor: colors.surfaceAlt,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: 8,
    paddingVertical: 12,
    paddingHorizontal: 16,
    alignItems: 'center',
  },
  text: { color: colors.info, fontWeight: '600' },
});
