import Link from 'next/link';
import { CheckCircle2, Clock, CreditCard, MessageCircle, XCircle } from 'lucide-react';
import { Badge, Card, CardContent, CardDescription, CardHeader, CardTitle } from '@cloudvision/ui';
import type { BillingOverview } from '@cloudvision/shared';
import { OutboundUsageMeter } from '@/components/billing/outbound-usage-meter';

/**
 * The dashboard a customer sees before their subscription is active.
 *
 * Deliberately small: what their account is called, where their payment
 * stands, and the one action that moves them forward. Every product module
 * is unavailable at this point, so nothing links to one.
 */
export function GettingStartedDashboard({
  displayName,
  email,
  workspaceName,
  billing,
}: {
  displayName: string | null;
  email: string;
  workspaceName: string | null;
  billing: BillingOverview | null;
}) {
  const state = billing?.state ?? 'NO_SUBSCRIPTION';
  const rejection = billing?.latestSubmission?.rejectionReason ?? null;

  return (
    <div className="mx-auto max-w-3xl space-y-6">
      <div>
        <h2 className="text-2xl font-semibold tracking-tight text-foreground">
          Welcome{displayName ? `, ${displayName}` : ''}
        </h2>
        <p className="mt-1 text-sm text-muted-foreground">
          Signed in as {email}
          {workspaceName ? ` · ${workspaceName}` : ''}
        </p>
      </div>

      <SubscriptionCard state={state} billing={billing} rejection={rejection} />

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Account status</CardTitle>
        </CardHeader>
        <CardContent className="grid gap-3 sm:grid-cols-3">
          <StatusRow label="Plan" value={billing?.planName ?? 'No plan selected'} />
          <StatusRow label="Subscription" value={subscriptionLabel(state)} />
          <StatusRow label="Payment" value={paymentLabel(state)} />
        </CardContent>
      </Card>

      {billing ? (
        <Card>
          <CardContent className="p-6">
            <OutboundUsageMeter usage={billing.outboundMessages} />
          </CardContent>
        </Card>
      ) : null}

      <Card>
        <CardHeader className="gap-1">
          <div className="flex items-center gap-2">
            <MessageCircle className="size-4 text-muted-foreground" />
            <CardTitle className="text-base">WhatsApp setup</CardTitle>
          </div>
          <CardDescription>
            {state === 'ACTIVE'
              ? 'Your subscription is active — connect your WhatsApp Business Account to start messaging.'
              : 'WhatsApp setup will be available after your subscription is approved.'}
          </CardDescription>
        </CardHeader>
        {state === 'ACTIVE' ? (
          <CardContent>
            <Link
              href="/settings/integrations/whatsapp"
              className="inline-flex h-9 items-center justify-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90"
            >
              Connect WhatsApp
            </Link>
          </CardContent>
        ) : null}
      </Card>
    </div>
  );
}

function SubscriptionCard({
  state,
  billing,
  rejection,
}: {
  state: BillingOverview['state'];
  billing: BillingOverview | null;
  rejection: string | null;
}) {
  if (state === 'PENDING_VERIFICATION') {
    return (
      <Card className="border-amber-500/50 bg-amber-500/5">
        <CardHeader className="gap-2">
          <div className="flex items-center gap-2">
            <Clock className="size-5 text-amber-600" />
            <CardTitle>Subscription status</CardTitle>
            <Badge variant="warning">Pending verification</Badge>
          </div>
          <CardDescription>
            We have received your payment proof. Your subscription will be activated after
            verification.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <ManageLink label="View submission" />
        </CardContent>
      </Card>
    );
  }

  if (state === 'ACTIVE') {
    return (
      <Card className="border-emerald-500/50 bg-emerald-500/5">
        <CardHeader className="gap-2">
          <div className="flex items-center gap-2">
            <CheckCircle2 className="size-5 text-emerald-600" />
            <CardTitle>Subscription status</CardTitle>
            <Badge variant="success">Active</Badge>
          </div>
          <CardDescription>
            Plan: {billing?.planName ?? '—'}
            {billing?.whatsappConnected ? '' : ' · Next step: Connect WhatsApp'}
          </CardDescription>
        </CardHeader>
        <CardContent>
          <ManageLink label="Manage subscription" />
        </CardContent>
      </Card>
    );
  }

  if (state === 'REJECTED') {
    return (
      <Card className="border-destructive/50 bg-destructive/5">
        <CardHeader className="gap-2">
          <div className="flex items-center gap-2">
            <XCircle className="size-5 text-destructive" />
            <CardTitle>Payment not verified</CardTitle>
            <Badge variant="danger">Rejected</Badge>
          </div>
          <CardDescription>
            {rejection ? `Reason: ${rejection}` : 'Your last payment proof could not be verified.'}
          </CardDescription>
        </CardHeader>
        <CardContent>
          <ManageLink label="Submit new payment proof" />
        </CardContent>
      </Card>
    );
  }

  // NO_SUBSCRIPTION and PENDING_PAYMENT share one call to action: pick a
  // plan (or finish paying for the one already chosen).
  return (
    <Card>
      <CardHeader className="gap-2">
        <div className="flex items-center gap-2">
          <CreditCard className="size-5 text-muted-foreground" />
          <CardTitle>No active subscription</CardTitle>
        </div>
        <CardDescription>
          {state === 'PENDING_PAYMENT' && billing?.planName
            ? `You selected the ${billing.planName} plan. Submit your payment proof to activate your account.`
            : 'Choose a plan and submit your payment proof to activate your account.'}
        </CardDescription>
      </CardHeader>
      <CardContent>
        <ManageLink label={state === 'PENDING_PAYMENT' ? 'Manage subscription' : 'Choose plan'} />
      </CardContent>
    </Card>
  );
}

function ManageLink({ label }: { label: string }) {
  return (
    <Link
      href="/subscription"
      className="inline-flex h-9 items-center justify-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90"
    >
      {label}
    </Link>
  );
}

function StatusRow({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <p className="text-xs uppercase tracking-wide text-muted-foreground">{label}</p>
      <p className="mt-0.5 text-sm font-medium text-foreground">{value}</p>
    </div>
  );
}

export function subscriptionLabel(state: BillingOverview['state']): string {
  switch (state) {
    case 'ACTIVE':
      return 'Active';
    case 'PENDING_VERIFICATION':
      return 'Pending verification';
    case 'REJECTED':
      return 'Rejected';
    case 'PENDING_PAYMENT':
      return 'Awaiting payment';
    default:
      return 'No subscription';
  }
}

export function paymentLabel(state: BillingOverview['state']): string {
  switch (state) {
    case 'ACTIVE':
      return 'Verified';
    case 'PENDING_VERIFICATION':
      return 'Pending verification';
    case 'REJECTED':
      return 'Rejected';
    default:
      return 'Not submitted';
  }
}
