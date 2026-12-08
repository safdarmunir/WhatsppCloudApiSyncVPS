-- CreateEnum
CREATE TYPE "PlatformRole" AS ENUM ('USER', 'SUPER_ADMIN');

-- CreateEnum
CREATE TYPE "SubscriptionStatus" AS ENUM ('TRIALING', 'ACTIVE', 'PAST_DUE', 'SUSPENDED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "OnboardingStep" AS ENUM ('ACCOUNT_CREATED', 'EMAIL_VERIFICATION', 'COMPANY_CREATED', 'PLAN_SELECTION', 'WHATSAPP_CONNECTION', 'TEMPLATE_SYNC', 'COMPLETED');

-- AlterTable
ALTER TABLE "users" ADD COLUMN     "email_verified_at" TIMESTAMPTZ(6),
ADD COLUMN     "platform_role" "PlatformRole" NOT NULL DEFAULT 'USER',
ADD COLUMN     "reviewer_bypass" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "plans" (
    "id" UUID NOT NULL,
    "name" VARCHAR(120) NOT NULL,
    "code" VARCHAR(60) NOT NULL,
    "description" TEXT,
    "monthly_price" DECIMAL(10,2) NOT NULL,
    "yearly_price" DECIMAL(10,2) NOT NULL,
    "trial_days" INTEGER NOT NULL DEFAULT 14,
    "team_member_limit" INTEGER NOT NULL,
    "whatsapp_number_limit" INTEGER NOT NULL,
    "contact_limit" INTEGER NOT NULL,
    "monthly_outbound_message_limit" INTEGER NOT NULL,
    "campaign_limit" INTEGER NOT NULL,
    "automation_limit" INTEGER NOT NULL,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "plans_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "workspace_subscriptions" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "plan_id" UUID NOT NULL,
    "status" "SubscriptionStatus" NOT NULL DEFAULT 'TRIALING',
    "trial_ends_at" TIMESTAMPTZ(6),
    "activated_at" TIMESTAMPTZ(6),
    "suspended_at" TIMESTAMPTZ(6),
    "cancelled_at" TIMESTAMPTZ(6),
    "changed_by_user_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "workspace_subscriptions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "onboarding_progress" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "current_step" "OnboardingStep" NOT NULL DEFAULT 'EMAIL_VERIFICATION',
    "completed_at" TIMESTAMPTZ(6),
    "template_sync_skipped_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "onboarding_progress_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "plans_code_key" ON "plans"("code");

-- CreateIndex
CREATE INDEX "plans_is_active_sort_order_idx" ON "plans"("is_active", "sort_order");

-- CreateIndex
CREATE INDEX "workspace_subscriptions_plan_id_idx" ON "workspace_subscriptions"("plan_id");

-- CreateIndex
CREATE INDEX "workspace_subscriptions_status_idx" ON "workspace_subscriptions"("status");

-- CreateIndex
CREATE UNIQUE INDEX "workspace_subscriptions_organization_id_company_id_key" ON "workspace_subscriptions"("organization_id", "company_id");

-- CreateIndex
CREATE UNIQUE INDEX "onboarding_progress_organization_id_company_id_key" ON "onboarding_progress"("organization_id", "company_id");

-- AddForeignKey
ALTER TABLE "workspace_subscriptions" ADD CONSTRAINT "workspace_subscriptions_organization_id_company_id_fkey" FOREIGN KEY ("organization_id", "company_id") REFERENCES "companies"("organization_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workspace_subscriptions" ADD CONSTRAINT "workspace_subscriptions_plan_id_fkey" FOREIGN KEY ("plan_id") REFERENCES "plans"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workspace_subscriptions" ADD CONSTRAINT "workspace_subscriptions_changed_by_user_id_fkey" FOREIGN KEY ("changed_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "onboarding_progress" ADD CONSTRAINT "onboarding_progress_organization_id_company_id_fkey" FOREIGN KEY ("organization_id", "company_id") REFERENCES "companies"("organization_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Data backfill: every workspace (Company) that already exists predates the
-- onboarding system entirely and must never be retroactively forced into
-- it. One COMPLETED onboarding_progress row per pre-existing company,
-- including the reviewer's — reviewer@example.com additionally gets
-- reviewer_bypass=true via the idempotent seed:reviewer script (belt and
-- suspenders; this backfill alone is already sufficient on its own).
INSERT INTO "onboarding_progress" ("id", "organization_id", "company_id", "current_step", "completed_at", "created_at", "updated_at")
SELECT gen_random_uuid(), c."organization_id", c."id", 'COMPLETED', now(), now(), now()
FROM "companies" c
ON CONFLICT ("organization_id", "company_id") DO NOTHING;
