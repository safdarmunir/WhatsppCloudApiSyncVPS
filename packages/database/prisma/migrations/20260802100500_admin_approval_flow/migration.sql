-- AlterTable
ALTER TABLE "onboarding_progress" DROP COLUMN "template_sync_skipped_at";

-- AlterTable
ALTER TABLE "plans" DROP COLUMN "trial_days";

-- AlterTable
ALTER TABLE "workspace_subscriptions" DROP COLUMN "trial_ends_at",
ADD COLUMN     "approved_at" TIMESTAMPTZ(6),
ADD COLUMN     "approved_by_user_id" UUID,
ADD COLUMN     "rejected_at" TIMESTAMPTZ(6),
ADD COLUMN     "rejection_reason" TEXT,
ALTER COLUMN "status" SET DEFAULT 'PENDING_APPROVAL';

-- AddForeignKey
ALTER TABLE "workspace_subscriptions" ADD CONSTRAINT "workspace_subscriptions_approved_by_user_id_fkey" FOREIGN KEY ("approved_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Data backfill: there is no trial state as of this migration. Every
-- pre-existing TRIALING subscription (created by Milestone 1's self-service
-- plan selection, before the admin-approval flow existed) is grandfathered
-- straight to ACTIVE rather than being retroactively forced through
-- approval — these are existing, already-in-use workspaces.
UPDATE "workspace_subscriptions"
SET "status" = 'ACTIVE', "activated_at" = COALESCE("activated_at", now())
WHERE "status" = 'TRIALING';

-- Data backfill: WhatsApp connection and template sync are no longer part
-- of onboarding at all (see rule 10 of the Milestone 2 spec). Any
-- pre-existing workspace whose checklist was mid-way through those two
-- retired steps already had a subscription selected under the old flow —
-- grandfather it straight to COMPLETED rather than leaving it stuck on a
-- step that can never be reached again.
UPDATE "onboarding_progress"
SET "current_step" = 'COMPLETED', "completed_at" = COALESCE("completed_at", now())
WHERE "current_step" IN ('WHATSAPP_CONNECTION', 'TEMPLATE_SYNC');
