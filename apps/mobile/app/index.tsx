import { Redirect } from 'expo-router';
import { useAuth } from '../src/auth/auth-context';
import { LoadingSpinner } from '../src/components';

export default function Index() {
  const { status } = useAuth();

  if (status === 'loading') return <LoadingSpinner />;
  if (status === 'signedOut') return <Redirect href="/(auth)/login" />;
  if (status === 'needsWorkspace') return <Redirect href="/(auth)/select-workspace" />;
  // There is no admin mode in this app and no role-based branch here —
  // every authenticated user, including a platform administrator, lands on
  // the normal CRM dashboard. Super Admin/plan administration stay
  // web-only (see WebPortalButton) by simply never having a mobile screen,
  // not by a runtime check.
  return <Redirect href="/(app)/(tabs)" />;
}
