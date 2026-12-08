import type { ReactNode } from 'react';
import { redirect } from 'next/navigation';
import type { OnboardingStatus } from '@cloudvision/shared';
import { getBillingOverview, getCurrentSession, getWorkspaces, serverApiFetch } from '@/lib/server-api';
import { AppShellClient } from '@/components/app-shell-client';

export default async function ProtectedLayout({ children }: { children: ReactNode }) {
  const session = await getCurrentSession();
  if (!session) {
    redirect('/login');
  }

  // Only the suspended check lives here — whether onboarding/approval is
  // complete is gated per-page (see requireApproved() in server-api.ts) so
  // that /settings (account settings, reachable pre-approval per rule 6 of
  // the Milestone 2 spec) can share this same shell without being blocked
  // by the pages that must not be.
  const statusRes = await serverApiFetch('/onboarding/status');
  const status = (await statusRes.json().catch(() => null)) as OnboardingStatus | null;
  if (status && !status.bypassed && status.suspended) {
    redirect('/account-suspended');
  }

  const [workspaces, billing] = await Promise.all([getWorkspaces(), getBillingOverview()]);

  // Who keeps the full sidebar:
  //   - the reviewer bypass;
  //   - `billing.entitled`, which mirrors the API's
  //     ENTITLED_SUBSCRIPTION_STATUSES (ACTIVE, TRIALING, PAST_DUE) so the
  //     shell and the backend never disagree. PAST_DUE is a payment grace
  //     state, so it keeps full access while the customer settles up.
  //
  // Everything else gets the reduced shell, deliberately: SUSPENDED,
  // CANCELLED, a pending or rejected payment, and NO_SUBSCRIPTION. That last
  // one is exactly the state a brand-new signup is in — signup creates no
  // WorkspaceSubscription and no PaymentSubmission — so treating it as
  // entitled would hand every new account the whole product for free.
  //
  // `billing === null` is NOT an entitlement case. getBillingOverview()
  // returns null only when the API read itself fails, and this fails open so
  // a transient backend blip cannot lock out paying customers. It says
  // "unknown", never "legacy".
  const subscriptionActive =
    Boolean(status?.bypassed) || billing === null || billing.entitled;

  return (
    <AppShellClient
      user={session.user}
      tenant={session.tenant}
      workspaces={workspaces}
      subscriptionActive={subscriptionActive}
    >
      {children}
    </AppShellClient>
  );
}
