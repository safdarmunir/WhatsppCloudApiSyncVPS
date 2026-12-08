import { Stack } from 'expo-router';
import { colors } from '../../../../src/theme/colors';

export default function CampaignsStackLayout() {
  return (
    <Stack
      screenOptions={{
        headerStyle: { backgroundColor: colors.surface },
        headerTintColor: colors.text,
        contentStyle: { backgroundColor: colors.background },
      }}
    >
      <Stack.Screen name="index" options={{ title: 'Campaigns' }} />
      <Stack.Screen name="[campaignId]" options={{ title: 'Campaign' }} />
    </Stack>
  );
}
