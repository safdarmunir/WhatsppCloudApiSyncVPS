import type { OnboardingStatus } from '@cloudvision/shared/billing';
import { apiRequest } from '../client';

export function getOnboardingStatus(): Promise<OnboardingStatus> {
  return apiRequest<OnboardingStatus>('/onboarding/status');
}
