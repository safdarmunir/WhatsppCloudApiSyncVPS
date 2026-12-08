import { Check } from 'lucide-react';
import { cn } from '@cloudvision/ui';
import type { OnboardingStep } from '@cloudvision/shared';

const STEPS: Array<{ step: OnboardingStep; label: string }> = [
  { step: 'EMAIL_VERIFICATION', label: 'Verify your email' },
  { step: 'PLAN_SELECTION', label: 'Choose a plan' },
  { step: 'PENDING_APPROVAL', label: 'Awaiting approval' },
];

const ORDER: OnboardingStep[] = [
  'ACCOUNT_CREATED',
  'EMAIL_VERIFICATION',
  'COMPANY_CREATED',
  'PLAN_SELECTION',
  'PENDING_APPROVAL',
  'COMPLETED',
];

export function StepList({ currentStep }: { currentStep: OnboardingStep }) {
  const currentIndex = ORDER.indexOf(currentStep);

  return (
    <ol className="space-y-3">
      {STEPS.map(({ step, label }) => {
        const stepIndex = ORDER.indexOf(step);
        const done = stepIndex < currentIndex;
        const active = step === currentStep;
        return (
          <li
            key={step}
            className={cn(
              'flex items-center gap-3 rounded-md border px-3 py-2 text-sm',
              active ? 'border-primary bg-primary/5 font-medium text-foreground' : 'border-border text-muted-foreground',
            )}
          >
            <span
              className={cn(
                'flex h-5 w-5 shrink-0 items-center justify-center rounded-full border text-[11px]',
                done
                  ? 'border-primary bg-primary text-primary-foreground'
                  : active
                    ? 'border-primary text-primary'
                    : 'border-border',
              )}
            >
              {done ? <Check className="h-3 w-3" /> : null}
            </span>
            {label}
          </li>
        );
      })}
    </ol>
  );
}
