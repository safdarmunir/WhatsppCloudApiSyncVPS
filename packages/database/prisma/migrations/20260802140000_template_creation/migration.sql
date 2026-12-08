-- Extends WhatsAppTemplateStatus with the states a locally-created template
-- moves through before Meta ever sees it (DRAFT, SUBMITTING) and a
-- submission-failure state (ERROR) distinct from a Meta-side REJECTED.
ALTER TYPE "WhatsAppTemplateStatus" ADD VALUE 'DRAFT';
ALTER TYPE "WhatsAppTemplateStatus" ADD VALUE 'SUBMITTING';
ALTER TYPE "WhatsAppTemplateStatus" ADD VALUE 'ERROR';

-- AlterTable
ALTER TABLE "whatsapp_templates" ADD COLUMN     "created_by_user_id" UUID,
ADD COLUMN     "status_reason" TEXT;

-- AddForeignKey
ALTER TABLE "whatsapp_templates" ADD CONSTRAINT "whatsapp_templates_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
