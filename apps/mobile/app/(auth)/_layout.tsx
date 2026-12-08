import { Redirect, Stack } from 'expo-router';
import { useAuth } from '../../src/auth/auth-context';
import { colors } from '../../src/theme/colors';

export default function AuthLayout() {
  const { status } = useAuth();

  // A fully authenticated + workspace-selected user has no business seeing
  // the login/select-workspace screens (e.g. backing into this group).
  if (status === 'ready') return <Redirect href="/(app)/(tabs)" />;

  return (
    <Stack
      screenOptions={{
        headerShown: false,
        contentStyle: { backgroundColor: colors.background },
      }}
    />
  );
}
