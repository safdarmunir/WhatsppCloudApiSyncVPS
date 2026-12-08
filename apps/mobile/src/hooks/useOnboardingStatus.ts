import { useQuery } from '@tanstack/react-query';
import { onboardingApi } from '../api/endpoints';

export function useOnboardingStatus() {
  return useQuery({
    queryKey: ['onboarding', 'status'],
    queryFn: () => onboardingApi.getOnboardingStatus(),
  });
}
