-- Split into its own migration deliberately: Postgres requires a newly
-- added enum value to be committed before it can be referenced anywhere
-- (including in a column DEFAULT clause) — see the immediately-following
-- migration, which sets workspace_subscriptions.status's default to the
-- PENDING_APPROVAL value added here.

-- AlterEnum
ALTER TYPE "OnboardingStep" ADD VALUE 'PENDING_APPROVAL';

-- AlterEnum
ALTER TYPE "SubscriptionStatus" ADD VALUE 'PENDING_APPROVAL';
ALTER TYPE "SubscriptionStatus" ADD VALUE 'REJECTED';
