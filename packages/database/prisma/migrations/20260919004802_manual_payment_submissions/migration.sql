-- CreateEnum
CREATE TYPE "BillingCycle" AS ENUM ('MONTHLY', 'YEARLY');

-- CreateEnum
CREATE TYPE "PaymentMethod" AS ENUM ('MOBILE_WALLET', 'BANK_TRANSFER');

-- CreateEnum
CREATE TYPE "PaymentSubmissionStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED');

-- AlterTable
ALTER TABLE "plans" ALTER COLUMN "max_email_senders" DROP DEFAULT,
ALTER COLUMN "max_recipients_per_campaign" DROP DEFAULT,
ALTER COLUMN "monthly_email_campaign_sends" DROP DEFAULT,
ALTER COLUMN "monthly_whatsapp_campaign_sends" DROP DEFAULT;

-- CreateTable
CREATE TABLE "payment_submissions" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "plan_id" UUID NOT NULL,
    "amount" DECIMAL(12,2) NOT NULL,
    "currency" "Currency" NOT NULL,
    "billing_cycle" "BillingCycle" NOT NULL,
    "method" "PaymentMethod" NOT NULL,
    "reference_id" VARCHAR(120) NOT NULL,
    "note" TEXT,
    "status" "PaymentSubmissionStatus" NOT NULL DEFAULT 'PENDING',
    "receipt_data" BYTEA NOT NULL,
    "receipt_mime_type" VARCHAR(120) NOT NULL,
    "receipt_filename" VARCHAR(255) NOT NULL,
    "receipt_bytes" INTEGER NOT NULL,
    "submitted_by_user_id" UUID NOT NULL,
    "submitted_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "reviewed_by_user_id" UUID,
    "reviewed_at" TIMESTAMPTZ(6),
    "rejection_reason" TEXT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "payment_submissions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "payment_submissions_organization_id_company_id_status_idx" ON "payment_submissions"("organization_id", "company_id", "status");

-- CreateIndex
CREATE INDEX "payment_submissions_status_submitted_at_idx" ON "payment_submissions"("status", "submitted_at");

-- CreateIndex
CREATE INDEX "payment_submissions_plan_id_idx" ON "payment_submissions"("plan_id");

-- CreateIndex
CREATE UNIQUE INDEX "payment_submissions_organization_id_company_id_id_key" ON "payment_submissions"("organization_id", "company_id", "id");

-- AddForeignKey
ALTER TABLE "payment_submissions" ADD CONSTRAINT "payment_submissions_organization_id_company_id_fkey" FOREIGN KEY ("organization_id", "company_id") REFERENCES "companies"("organization_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payment_submissions" ADD CONSTRAINT "payment_submissions_plan_id_fkey" FOREIGN KEY ("plan_id") REFERENCES "plans"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payment_submissions" ADD CONSTRAINT "payment_submissions_submitted_by_user_id_fkey" FOREIGN KEY ("submitted_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payment_submissions" ADD CONSTRAINT "payment_submissions_reviewed_by_user_id_fkey" FOREIGN KEY ("reviewed_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- At most one PENDING payment submission per workspace. Prisma's schema
-- language cannot express a partial unique index, so it lives here: this is
-- what actually stops a double submission (the API's own check races), and
-- it deliberately does not constrain APPROVED/REJECTED rows, so a customer
-- whose payment was rejected can always submit again and the full history
-- is retained.
CREATE UNIQUE INDEX "payment_submissions_one_pending_per_workspace"
  ON "payment_submissions" ("organization_id", "company_id")
  WHERE "status" = 'PENDING';
