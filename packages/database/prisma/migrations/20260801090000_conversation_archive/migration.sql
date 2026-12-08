-- AlterTable
ALTER TABLE "conversations" ADD COLUMN     "archived_at" TIMESTAMPTZ(6),
ADD COLUMN     "archived_by_user_id" UUID;

-- CreateIndex
CREATE INDEX "conversations_organization_id_company_id_archived_at_idx" ON "conversations"("organization_id", "company_id", "archived_at");

-- AddForeignKey
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_archived_by_user_id_fkey" FOREIGN KEY ("archived_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

