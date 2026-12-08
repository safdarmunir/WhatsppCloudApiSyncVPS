-- CreateEnum
CREATE TYPE "CampaignChannel" AS ENUM ('WHATSAPP', 'EMAIL');

-- CreateEnum
CREATE TYPE "CampaignStatus" AS ENUM ('DRAFT', 'SCHEDULED', 'QUEUED', 'RUNNING', 'PAUSED', 'COMPLETED', 'FAILED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "CampaignRecipientStatus" AS ENUM ('QUEUED', 'SENT', 'DELIVERED', 'READ', 'OPENED', 'CLICKED', 'BOUNCED', 'FAILED', 'UNSUBSCRIBED');

-- CreateEnum
CREATE TYPE "EmailEncryptionMode" AS ENUM ('NONE', 'SSL', 'STARTTLS');

-- CreateEnum
CREATE TYPE "EmailSenderStatus" AS ENUM ('UNVERIFIED', 'VERIFIED', 'ERROR');

-- CreateEnum
CREATE TYPE "SuppressionReason" AS ENUM ('UNSUBSCRIBED', 'BOUNCED', 'MANUAL');

-- AlterTable
-- DEFAULT 0 lets this apply cleanly to the already-seeded plans table;
-- seed-plans.ts is re-run right after this migration to backfill the real
-- per-plan limits (see the Campaigns module build report).
ALTER TABLE "plans" ADD COLUMN     "max_email_senders" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "max_recipients_per_campaign" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "monthly_email_campaign_sends" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "monthly_whatsapp_campaign_sends" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "campaigns" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "channel" "CampaignChannel" NOT NULL,
    "name" VARCHAR(200) NOT NULL,
    "status" "CampaignStatus" NOT NULL DEFAULT 'DRAFT',
    "group_id" UUID NOT NULL,
    "connection_id" UUID,
    "template_id" UUID,
    "header_media_url" TEXT,
    "variable_mapping" JSONB,
    "test_phone_number" VARCHAR(32),
    "email_sender_id" UUID,
    "from_name" VARCHAR(200),
    "from_email" VARCHAR(320),
    "reply_to" VARCHAR(320),
    "subject" VARCHAR(300),
    "preview_text" VARCHAR(300),
    "html_content" TEXT,
    "test_recipient_email" VARCHAR(320),
    "send_rate_per_minute" INTEGER,
    "scheduled_at" TIMESTAMPTZ(6),
    "total_recipients" INTEGER NOT NULL DEFAULT 0,
    "eligible_recipients" INTEGER NOT NULL DEFAULT 0,
    "created_by_user_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "started_at" TIMESTAMPTZ(6),
    "completed_at" TIMESTAMPTZ(6),
    "paused_at" TIMESTAMPTZ(6),
    "cancelled_at" TIMESTAMPTZ(6),

    CONSTRAINT "campaigns_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "campaign_recipients" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "campaign_id" UUID NOT NULL,
    "contact_id" UUID NOT NULL,
    "status" "CampaignRecipientStatus" NOT NULL DEFAULT 'QUEUED',
    "destination" VARCHAR(320) NOT NULL,
    "meta_message_id" VARCHAR(160),
    "failure_reason" VARCHAR(300),
    "queued_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sent_at" TIMESTAMPTZ(6),
    "delivered_at" TIMESTAMPTZ(6),
    "read_at" TIMESTAMPTZ(6),
    "opened_at" TIMESTAMPTZ(6),
    "clicked_at" TIMESTAMPTZ(6),
    "bounced_at" TIMESTAMPTZ(6),
    "failed_at" TIMESTAMPTZ(6),
    "unsubscribed_at" TIMESTAMPTZ(6),

    CONSTRAINT "campaign_recipients_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "email_senders" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "from_name" VARCHAR(200) NOT NULL,
    "from_email" VARCHAR(320) NOT NULL,
    "reply_to" VARCHAR(320),
    "smtp_host" VARCHAR(255) NOT NULL,
    "smtp_port" INTEGER NOT NULL,
    "smtp_username" VARCHAR(255) NOT NULL,
    "encrypted_smtp_password" TEXT,
    "smtp_password_encryption_metadata" JSONB,
    "encryption_mode" "EmailEncryptionMode" NOT NULL DEFAULT 'STARTTLS',
    "status" "EmailSenderStatus" NOT NULL DEFAULT 'UNVERIFIED',
    "last_tested_at" TIMESTAMPTZ(6),
    "last_test_error" VARCHAR(300),
    "created_by_user_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "email_senders_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "campaign_settings" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "default_connection_id" UUID,
    "default_test_phone_number" VARCHAR(32),
    "default_whatsapp_send_rate_per_minute" INTEGER NOT NULL DEFAULT 60,
    "retry_failed_messages" BOOLEAN NOT NULL DEFAULT false,
    "max_retry_attempts" INTEGER NOT NULL DEFAULT 3,
    "default_email_sender_id" UUID,
    "email_rate_per_minute" INTEGER NOT NULL DEFAULT 100,
    "max_recipients_per_campaign" INTEGER,
    "daily_send_limit" INTEGER,
    "monthly_send_limit" INTEGER,
    "default_group_id" UUID,
    "default_schedule_timezone" VARCHAR(80) NOT NULL DEFAULT 'UTC',
    "default_campaign_naming_format" VARCHAR(200),
    "updated_by_user_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "campaign_settings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "suppression_entries" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "contact_id" UUID NOT NULL,
    "channel" "CampaignChannel" NOT NULL,
    "reason" "SuppressionReason" NOT NULL,
    "source" VARCHAR(120),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "suppression_entries_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "campaigns_organization_id_company_id_status_idx" ON "campaigns"("organization_id", "company_id", "status");

-- CreateIndex
CREATE INDEX "campaigns_organization_id_company_id_channel_idx" ON "campaigns"("organization_id", "company_id", "channel");

-- CreateIndex
CREATE UNIQUE INDEX "campaigns_organization_id_company_id_id_key" ON "campaigns"("organization_id", "company_id", "id");

-- CreateIndex
CREATE INDEX "campaign_recipients_organization_id_company_id_campaign_id__idx" ON "campaign_recipients"("organization_id", "company_id", "campaign_id", "status");

-- CreateIndex
CREATE INDEX "campaign_recipients_organization_id_company_id_meta_message_idx" ON "campaign_recipients"("organization_id", "company_id", "meta_message_id");

-- CreateIndex
CREATE UNIQUE INDEX "campaign_recipients_organization_id_company_id_campaign_id__key" ON "campaign_recipients"("organization_id", "company_id", "campaign_id", "contact_id");

-- CreateIndex
CREATE INDEX "email_senders_organization_id_company_id_idx" ON "email_senders"("organization_id", "company_id");

-- CreateIndex
CREATE UNIQUE INDEX "email_senders_organization_id_company_id_id_key" ON "email_senders"("organization_id", "company_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "campaign_settings_organization_id_company_id_key" ON "campaign_settings"("organization_id", "company_id");

-- CreateIndex
CREATE UNIQUE INDEX "suppression_entries_organization_id_company_id_contact_id_c_key" ON "suppression_entries"("organization_id", "company_id", "contact_id", "channel");

-- AddForeignKey
ALTER TABLE "campaigns" ADD CONSTRAINT "campaigns_organization_id_company_id_fkey" FOREIGN KEY ("organization_id", "company_id") REFERENCES "companies"("organization_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "campaigns" ADD CONSTRAINT "campaigns_organization_id_company_id_group_id_fkey" FOREIGN KEY ("organization_id", "company_id", "group_id") REFERENCES "groups"("organization_id", "company_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "campaigns" ADD CONSTRAINT "campaigns_organization_id_company_id_connection_id_fkey" FOREIGN KEY ("organization_id", "company_id", "connection_id") REFERENCES "whatsapp_connections"("organization_id", "company_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "campaigns" ADD CONSTRAINT "campaigns_organization_id_company_id_template_id_fkey" FOREIGN KEY ("organization_id", "company_id", "template_id") REFERENCES "whatsapp_templates"("organization_id", "company_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "campaigns" ADD CONSTRAINT "campaigns_organization_id_company_id_email_sender_id_fkey" FOREIGN KEY ("organization_id", "company_id", "email_sender_id") REFERENCES "email_senders"("organization_id", "company_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "campaigns" ADD CONSTRAINT "campaigns_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "campaign_recipients" ADD CONSTRAINT "campaign_recipients_organization_id_company_id_campaign_id_fkey" FOREIGN KEY ("organization_id", "company_id", "campaign_id") REFERENCES "campaigns"("organization_id", "company_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "campaign_recipients" ADD CONSTRAINT "campaign_recipients_organization_id_company_id_contact_id_fkey" FOREIGN KEY ("organization_id", "company_id", "contact_id") REFERENCES "contacts"("organization_id", "company_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "email_senders" ADD CONSTRAINT "email_senders_organization_id_company_id_fkey" FOREIGN KEY ("organization_id", "company_id") REFERENCES "companies"("organization_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "email_senders" ADD CONSTRAINT "email_senders_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "campaign_settings" ADD CONSTRAINT "campaign_settings_organization_id_company_id_fkey" FOREIGN KEY ("organization_id", "company_id") REFERENCES "companies"("organization_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "campaign_settings" ADD CONSTRAINT "campaign_settings_updated_by_user_id_fkey" FOREIGN KEY ("updated_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "suppression_entries" ADD CONSTRAINT "suppression_entries_organization_id_company_id_fkey" FOREIGN KEY ("organization_id", "company_id") REFERENCES "companies"("organization_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "suppression_entries" ADD CONSTRAINT "suppression_entries_organization_id_company_id_contact_id_fkey" FOREIGN KEY ("organization_id", "company_id", "contact_id") REFERENCES "contacts"("organization_id", "company_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

