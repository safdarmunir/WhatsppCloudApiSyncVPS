import { redirect } from 'next/navigation';
import { hasPermission, PERMISSIONS, type OnboardingStatus } from '@cloudvision/shared';
import { getCurrentSession, getPlans, serverApiFetch } from '@/lib/server-api';
import { PlanSelectGrid } from '@/app/plans/plan-select-grid';
import { StepList } from './step-list';
import { EmailVerificationStep } from './email-verification-step';
import { PendingApprovalStep } from './pending-approval-step';

export default async function OnboardingPage() {
  const session = await getCurrentSession();
  if (!session) {
    redirect('/login');
  }

  const statusRes = await serverApiFetch('/onboarding/status');
  const status = (await statusRes.json()) as OnboardingStatus;

  if (status.bypassed || status.currentStep === 'COMPLETED') {
    redirect('/dashboard');
  }
  if (status.suspended) {
    redirect('/account-suspended');
  }
  // PLAN_SELECTION is the one step only a billing-authorized owner/admin
  // can act on (POST /plans/select requires BILLING_MANAGE). An existing
  // team member without that permission has nothing to do here — send them
  // straight into the workspace instead of showing the Choose Plan flow.
  // Every other step (PENDING_APPROVAL included) still applies to everyone.
  if (
    status.currentStep === 'PLAN_SELECTION' &&
    !hasPermission(session.tenant?.role, PERMISSIONS.BILLING_MANAGE)
  ) {
    redirect('/dashboard');
  }

  // The plan step needs room for three side-by-side pricing cards next to the
  // step list; every other step keeps the narrower reading width it had.
  const isPlanStep = status.currentStep === 'PLAN_SELECTION';

  return (
    <div
      className={`mx-auto grid min-h-dvh grid-cols-1 gap-8 px-4 py-16 md:grid-cols-[220px_1fr] ${
        isPlanStep ? 'max-w-6xl' : 'max-w-4xl'
      }`}
    >
      <div>
        <h1 className="mb-4 text-xl font-semibold">Set up your workspace</h1>
        <StepList currentStep={status.currentStep} />
      </div>
      <div>
        {status.currentStep === 'EMAIL_VERIFICATION' ? (
          <EmailVerificationStep email={session.user.email} />
        ) : null}

        {isPlanStep ? <PlanStepLoader emailVerified={status.emailVerified} /> : null}

        {status.currentStep === 'PENDING_APPROVAL' ? <PendingApprovalStep status={status} /> : null}
      </div>
    </div>
  );
}

async function PlanStepLoader({ emailVerified }: { emailVerified: boolean }) {
  const plans = await getPlans();
  return (
    <div>
      <div className="mb-8">
        <h2 className="text-xl font-semibold tracking-tight">Choose your plan</h2>
        <p className="mt-1.5 text-sm text-muted-foreground">
          Submit your application for review. No card required.
        </p>
        {!emailVerified ? (
          <p className="mt-2 text-sm text-muted-foreground">
            Email verification will be completed during account approval.
          </p>
        ) : null}
      </div>
      <PlanSelectGrid plans={plans} />
    </div>
  );
}
