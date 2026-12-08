import { redirect } from 'next/navigation';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@cloudvision/ui';
import { getCurrentSession, serverApiFetch } from '@/lib/server-api';
import type { OnboardingStatus } from '@cloudvision/shared';
import { SignOutButton } from '@/components/sign-out-button';

export default async function AccountSuspendedPage() {
  const session = await getCurrentSession();
  if (!session) {
    redirect('/login');
  }

  const statusRes = await serverApiFetch('/onboarding/status');
  const status = (await statusRes.json().catch(() => null)) as OnboardingStatus | null;
  if (!status?.suspended) {
    redirect('/dashboard');
  }

  return (
    <div className="flex min-h-dvh items-center justify-center bg-muted/40 px-4">
      <Card className="w-full max-w-md">
        <CardHeader>
          <CardTitle>Your workspace is suspended</CardTitle>
          <CardDescription>
            This workspace&apos;s subscription is currently suspended, so access is limited.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3 text-sm text-muted-foreground">
          <p>Contact your platform administrator to reactivate this workspace.</p>
          <SignOutButton />
        </CardContent>
      </Card>
    </div>
  );
}
