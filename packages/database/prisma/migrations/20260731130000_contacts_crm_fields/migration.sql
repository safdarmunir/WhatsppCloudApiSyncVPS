-- AlterTable
ALTER TABLE "contacts" ADD COLUMN     "created_by_user_id" UUID,
ADD COLUMN     "last_contacted_at" TIMESTAMPTZ(6),
ADD COLUMN     "last_message_at" TIMESTAMPTZ(6),
ADD COLUMN     "notes" TEXT,
ADD COLUMN     "tags" TEXT[] DEFAULT ARRAY[]::TEXT[];

-- CreateIndex
CREATE INDEX "contacts_organization_id_company_id_display_name_idx" ON "contacts"("organization_id", "company_id", "display_name");

-- AddForeignKey
ALTER TABLE "contacts" ADD CONSTRAINT "contacts_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

