import Link from 'next/link';
import type { OnboardingStatus } from '@cloudvision/shared';
import { Alert, Card, CardContent, CardDescription, CardHeader, CardTitle } from '@cloudvision/ui';
import { SignOutButton } from '@/components/sign-out-button';

export function PendingApprovalStep({ status }: { status: OnboardingStatus }) {
  const rejected = status.subscriptionStatus === 'REJECTED';

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader>
          <CardTitle>{rejected ? 'Your application was not approved' : 'Your application is pending approval'}</CardTitle>
          <CardDescription>
            {rejected
              ? 'A member of our team reviewed your application and it was not approved this time.'
              : "We've received your application and a member of our team is reviewing it. You'll get access to your dashboard as soon as it's approved."}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          {rejected && status.rejectionReason ? <Alert>{status.rejectionReason}</Alert> : null}

          <div className="rounded-md border border-border p-3 text-sm">
            <p className="text-xs uppercase tracking-wide text-muted-foreground">Selected plan</p>
            <p className="font-medium text-foreground">{status.planName ?? 'No plan selected'}</p>
          </div>

          {!status.emailVerified ? (
            <p className="text-sm text-muted-foreground">
              Email verification will be completed during account approval.
            </p>
          ) : null}

          {rejected ? (
            <p className="text-sm text-muted-foreground">
              You can{' '}
              <Link href="/plans" className="font-medium text-foreground underline underline-offset-4">
                select a different plan
              </Link>{' '}
              to submit a new application.
            </p>
          ) : null}
        </CardContent>
      </Card>

      <div className="flex items-center gap-2 text-sm text-muted-foreground">
        <Link href="/settings" className="font-medium text-foreground underline underline-offset-4">
          Account settings
        </Link>
        <span>·</span>
        <SignOutButton />
      </div>
    </div>
  );
}
