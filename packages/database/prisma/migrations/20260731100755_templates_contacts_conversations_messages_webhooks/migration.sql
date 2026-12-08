-- CreateEnum
CREATE TYPE "WhatsAppTemplateStatus" AS ENUM ('APPROVED', 'PENDING', 'REJECTED', 'PAUSED', 'DISABLED', 'UNKNOWN');

-- CreateEnum
CREATE TYPE "ConversationStatus" AS ENUM ('OPEN', 'CLOSED');

-- CreateEnum
CREATE TYPE "MessageDirection" AS ENUM ('INBOUND', 'OUTBOUND');

-- CreateEnum
CREATE TYPE "MessageType" AS ENUM ('TEXT', 'TEMPLATE', 'UNKNOWN');

-- CreateEnum
CREATE TYPE "MessageStatus" AS ENUM ('RECEIVED', 'PENDING', 'SENT', 'DELIVERED', 'READ', 'FAILED');

-- CreateEnum
CREATE TYPE "MetaWebhookEventStatus" AS ENUM ('RECEIVED', 'PROCESSED', 'FAILED');

-- CreateTable
CREATE TABLE "whatsapp_templates" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "connection_id" UUID NOT NULL,
    "meta_template_id" VARCHAR(80),
    "name" VARCHAR(512) NOT NULL,
    "language" VARCHAR(32) NOT NULL,
    "category" VARCHAR(80),
    "status" "WhatsAppTemplateStatus" NOT NULL DEFAULT 'UNKNOWN',
    "components" JSONB NOT NULL,
    "last_synced_at" TIMESTAMPTZ(6) NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "whatsapp_templates_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "contacts" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "wa_id" VARCHAR(32) NOT NULL,
    "display_name" VARCHAR(200),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "contacts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "conversations" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "connection_id" UUID NOT NULL,
    "contact_id" UUID NOT NULL,
    "status" "ConversationStatus" NOT NULL DEFAULT 'OPEN',
    "unread_count" INTEGER NOT NULL DEFAULT 0,
    "last_inbound_at" TIMESTAMPTZ(6),
    "last_message_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "conversations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "messages" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "conversation_id" UUID NOT NULL,
    "contact_id" UUID NOT NULL,
    "template_id" UUID,
    "created_by_user_id" UUID,
    "direction" "MessageDirection" NOT NULL,
    "type" "MessageType" NOT NULL,
    "status" "MessageStatus" NOT NULL,
    "meta_message_id" VARCHAR(160),
    "client_request_id" UUID,
    "body" TEXT,
    "safe_error_message" VARCHAR(300),
    "sent_at" TIMESTAMPTZ(6),
    "delivered_at" TIMESTAMPTZ(6),
    "read_at" TIMESTAMPTZ(6),
    "failed_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "messages_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "meta_webhook_events" (
    "id" UUID NOT NULL,
    "event_digest" CHAR(64) NOT NULL,
    "meta_phone_number_id" VARCHAR(80),
    "organization_id" UUID,
    "company_id" UUID,
    "status" "MetaWebhookEventStatus" NOT NULL DEFAULT 'RECEIVED',
    "payload" JSONB NOT NULL,
    "safe_error_message" VARCHAR(300),
    "received_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "processed_at" TIMESTAMPTZ(6),

    CONSTRAINT "meta_webhook_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "whatsapp_templates_organization_id_company_id_status_idx" ON "whatsapp_templates"("organization_id", "company_id", "status");

-- CreateIndex
CREATE INDEX "whatsapp_templates_organization_id_company_id_connection_id_idx" ON "whatsapp_templates"("organization_id", "company_id", "connection_id");

-- CreateIndex
CREATE UNIQUE INDEX "whatsapp_templates_organization_id_company_id_id_key" ON "whatsapp_templates"("organization_id", "company_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "whatsapp_templates_organization_id_company_id_name_language_key" ON "whatsapp_templates"("organization_id", "company_id", "name", "language");

-- CreateIndex
CREATE UNIQUE INDEX "contacts_organization_id_company_id_id_key" ON "contacts"("organization_id", "company_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "contacts_organization_id_company_id_wa_id_key" ON "contacts"("organization_id", "company_id", "wa_id");

-- CreateIndex
CREATE INDEX "conversations_organization_id_company_id_last_message_at_idx" ON "conversations"("organization_id", "company_id", "last_message_at" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "conversations_organization_id_company_id_contact_id_key" ON "conversations"("organization_id", "company_id", "contact_id");

-- CreateIndex
CREATE UNIQUE INDEX "conversations_organization_id_company_id_id_key" ON "conversations"("organization_id", "company_id", "id");

-- CreateIndex
CREATE INDEX "messages_organization_id_company_id_conversation_id_created_idx" ON "messages"("organization_id", "company_id", "conversation_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "messages_organization_id_company_id_status_idx" ON "messages"("organization_id", "company_id", "status");

-- CreateIndex
CREATE UNIQUE INDEX "messages_organization_id_company_id_meta_message_id_key" ON "messages"("organization_id", "company_id", "meta_message_id");

-- CreateIndex
CREATE UNIQUE INDEX "messages_organization_id_company_id_client_request_id_key" ON "messages"("organization_id", "company_id", "client_request_id");

-- CreateIndex
CREATE UNIQUE INDEX "meta_webhook_events_event_digest_key" ON "meta_webhook_events"("event_digest");

-- CreateIndex
CREATE INDEX "meta_webhook_events_status_received_at_idx" ON "meta_webhook_events"("status", "received_at");

-- CreateIndex
CREATE INDEX "meta_webhook_events_organization_id_company_id_received_at_idx" ON "meta_webhook_events"("organization_id", "company_id", "received_at" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "whatsapp_connections_phone_number_id_key" ON "whatsapp_connections"("phone_number_id");

-- AddForeignKey
ALTER TABLE "whatsapp_templates" ADD CONSTRAINT "whatsapp_templates_organization_id_company_id_fkey" FOREIGN KEY ("organization_id", "company_id") REFERENCES "companies"("organization_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "whatsapp_templates" ADD CONSTRAINT "whatsapp_templates_organization_id_company_id_connection_i_fkey" FOREIGN KEY ("organization_id", "company_id", "connection_id") REFERENCES "whatsapp_connections"("organization_id", "company_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "contacts" ADD CONSTRAINT "contacts_organization_id_company_id_fkey" FOREIGN KEY ("organization_id", "company_id") REFERENCES "companies"("organization_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_organization_id_company_id_fkey" FOREIGN KEY ("organization_id", "company_id") REFERENCES "companies"("organization_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_organization_id_company_id_connection_id_fkey" FOREIGN KEY ("organization_id", "company_id", "connection_id") REFERENCES "whatsapp_connections"("organization_id", "company_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_organization_id_company_id_contact_id_fkey" FOREIGN KEY ("organization_id", "company_id", "contact_id") REFERENCES "contacts"("organization_id", "company_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "messages" ADD CONSTRAINT "messages_organization_id_company_id_fkey" FOREIGN KEY ("organization_id", "company_id") REFERENCES "companies"("organization_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "messages" ADD CONSTRAINT "messages_organization_id_company_id_conversation_id_fkey" FOREIGN KEY ("organization_id", "company_id", "conversation_id") REFERENCES "conversations"("organization_id", "company_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "messages" ADD CONSTRAINT "messages_organization_id_company_id_contact_id_fkey" FOREIGN KEY ("organization_id", "company_id", "contact_id") REFERENCES "contacts"("organization_id", "company_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "messages" ADD CONSTRAINT "messages_organization_id_company_id_template_id_fkey" FOREIGN KEY ("organization_id", "company_id", "template_id") REFERENCES "whatsapp_templates"("organization_id", "company_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "messages" ADD CONSTRAINT "messages_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

