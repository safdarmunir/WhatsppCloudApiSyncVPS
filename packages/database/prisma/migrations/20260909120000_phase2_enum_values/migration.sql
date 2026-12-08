-- Phase 2 (data integrity / queue reliability) — enum values only.
--
-- Split into its own migration deliberately, matching the existing
-- 20260802100000_admin_approval_enum_values precedent: Postgres requires a
-- newly added enum value to be committed before any later statement can
-- reference it (including a column DEFAULT or an UPDATE). The columns that
-- use these values are added in the immediately-following migration.

-- AlterEnum
-- CampaignRecipient.SENDING is the claimed/leased state that makes campaign
-- dispatch safe against concurrent workers.
ALTER TYPE "CampaignRecipientStatus" ADD VALUE 'SENDING';

-- AlterEnum
-- MetaWebhookEvent.ABANDONED marks an event whose replay budget is spent, so
-- permanently-failing events become visible instead of retrying forever.
ALTER TYPE "MetaWebhookEventStatus" ADD VALUE 'ABANDONED';
