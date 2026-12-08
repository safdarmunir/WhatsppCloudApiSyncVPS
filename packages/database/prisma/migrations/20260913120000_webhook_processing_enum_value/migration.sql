-- Webhook stranded-event recovery — enum value only.
--
-- Split into its own migration deliberately, matching the
-- 20260909120000_phase2_enum_values precedent: Postgres requires a newly
-- added enum value to be committed before any later statement can reference
-- it. The columns that accompany it are added in the following migration.

-- AlterEnum
-- MetaWebhookEvent.PROCESSING is the claimed/leased state that makes webhook
-- processing safe against concurrent processors and recoverable after a crash.
ALTER TYPE "MetaWebhookEventStatus" ADD VALUE 'PROCESSING' AFTER 'RECEIVED';
