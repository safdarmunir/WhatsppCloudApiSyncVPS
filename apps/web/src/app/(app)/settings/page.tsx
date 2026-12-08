import Link from 'next/link';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@cloudvision/ui';
import { getOnboardingStatus } from '@/lib/server-api';

const STATUS_LABEL: Record<string, string> = {
  PENDING_APPROVAL: 'Pending approval',
  REJECTED: 'Not approved',
  ACTIVE: 'Active',
  SUSPENDED: 'Suspended',
  CANCELLED: 'Cancelled',
  PAST_DUE: 'Past due',
  TRIALING: 'Active',
};

export default async function SettingsPage() {
  const status = await getOnboardingStatus();
  const approved = Boolean(status?.bypassed) || status?.currentStep === 'COMPLETED';

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader>
          <CardTitle>Plan</CardTitle>
          <CardDescription>Your workspace's selected plan and subscription status.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-1 text-sm">
          <p>
            <span className="text-muted-foreground">Plan: </span>
            {status?.planName ?? 'No plan selected'}
          </p>
          <p>
            <span className="text-muted-foreground">Status: </span>
            {status?.subscriptionStatus ? (STATUS_LABEL[status.subscriptionStatus] ?? status.subscriptionStatus) : '—'}
          </p>
          {status?.subscriptionStatus === 'REJECTED' && status.rejectionReason ? (
            <p className="text-destructive">{status.rejectionReason}</p>
          ) : null}
          {!approved ? (
            <p className="pt-2 text-muted-foreground">
              <Link href="/onboarding" className="font-medium text-foreground underline underline-offset-4">
                View application status
              </Link>
            </p>
          ) : null}
        </CardContent>
      </Card>

      {approved ? (
        <div className="grid gap-4 sm:grid-cols-2">
          <Link href="/settings/integrations/whatsapp">
            <Card className="transition-colors hover:border-primary/50">
              <CardHeader>
                <CardTitle>WhatsApp Integration</CardTitle>
                <CardDescription>Connect a WhatsApp Business number for this company.</CardDescription>
              </CardHeader>
            </Card>
          </Link>
          <Link href="/team">
            <Card className="transition-colors hover:border-primary/50">
              <CardHeader>
                <CardTitle>Team</CardTitle>
                <CardDescription>See who has access to this workspace.</CardDescription>
              </CardHeader>
            </Card>
          </Link>
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">
          Team and WhatsApp Integration become available once your workspace is approved.
        </p>
      )}
    </div>
  );
}
