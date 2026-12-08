-- Step 6: conversation assignment. Adds a single nullable owner column to
-- conversations — NULL means Unassigned. No data migration/backfill: every
-- existing row is valid as-is (NULL) the instant this column exists.

-- AlterTable
ALTER TABLE "conversations" ADD COLUMN     "assigned_to_user_id" UUID;

-- CreateIndex
CREATE INDEX "conversations_organization_id_company_id_assigned_to_user_i_idx" ON "conversations"("organization_id", "company_id", "assigned_to_user_id");

-- AddForeignKey
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_assigned_to_user_id_fkey" FOREIGN KEY ("assigned_to_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
