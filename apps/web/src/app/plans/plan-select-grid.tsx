'use client';

import * as React from 'react';
import { useRouter } from 'next/navigation';
import type { PlanSummary } from '@cloudvision/shared';
import { Alert, Button } from '@cloudvision/ui';
import { PlanCard } from '@/components/plan-card';

/**
 * Onboarding offers only Starter/Professional/Business — Enterprise is
 * deliberately excluded here (its backend Plan row is untouched, it just
 * isn't offered during self-serve signup). Prices/currency now come
 * straight from the backend-fetched `plans` prop (see
 * packages/database/src/seed-plans.ts + PlanCard's currency-aware
 * formatting) — no display-only override needed anymore.
 */
const ONBOARDING_PLAN_CODES = ['starter', 'professional', 'business'] as const;

export function PlanSelectGrid({ plans }: { plans: PlanSummary[] }) {
  const router = useRouter();
  const [pendingCode, setPendingCode] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);

  async function selectPlan(planCode: string) {
    setPendingCode(planCode);
    setError(null);

    try {
      const res = await fetch('/api/backend/plans/select', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ planCode }),
      });

      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { message?: string } | null;
        setError(body?.message ?? 'Unable to select this plan. Please try again.');
        return;
      }

      router.replace('/onboarding');
      router.refresh();
    } catch {
      setError('Unable to reach the server. Please try again.');
    } finally {
      setPendingCode(null);
    }
  }

  // Only Starter/Professional/Business are offered during onboarding, in
  // that fixed order, regardless of the order the backend returns them in.
  // plan.id/plan.code are untouched — selection still posts the backend's
  // own code.
  const onboardingPlans = ONBOARDING_PLAN_CODES.map((code) => plans.find((plan) => plan.code === code)).filter(
    (plan): plan is PlanSummary => plan !== undefined,
  );

  if (onboardingPlans.length === 0) {
    return <p className="text-center text-muted-foreground">Plans are not available right now.</p>;
  }

  return (
    <div className="space-y-6">
      {error ? <Alert>{error}</Alert> : null}
      <div className="mx-auto grid max-w-5xl gap-6 sm:grid-cols-2 lg:grid-cols-3">
        {onboardingPlans.map((plan) => (
          <PlanCard
            key={plan.id}
            plan={plan}
            highlighted={plan.code === 'professional'}
            badgeLabel="Most Popular"
            footer={
              <Button
                className="w-full"
                disabled={pendingCode !== null}
                onClick={() => selectPlan(plan.code)}
              >
                {pendingCode === plan.code ? 'Submitting…' : 'Select this plan'}
              </Button>
            }
          />
        ))}
      </div>
    </div>
  );
}
