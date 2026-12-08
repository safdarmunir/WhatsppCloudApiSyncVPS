import { Stack } from 'expo-router';
import { colors } from '../../../../src/theme/colors';

export default function InboxStackLayout() {
  return (
    <Stack
      screenOptions={{
        headerStyle: { backgroundColor: colors.surface },
        headerTintColor: colors.text,
        contentStyle: { backgroundColor: colors.background },
      }}
    >
      <Stack.Screen name="index" options={{ title: 'Inbox' }} />
      <Stack.Screen name="[conversationId]" options={{ title: 'Conversation' }} />
    </Stack>
  );
}
