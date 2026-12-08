-- Team inbox CRM: conversation status/priority/metrics, contact tags,
-- internal notes and saved replies. Additive only: no column is dropped,
-- no row is written, and every existing conversation keeps status OPEN
-- and priority NORMAL by default.

-- CreateEnum
CREATE TYPE "ConversationPriority" AS ENUM ('NORMAL', 'HIGH', 'URGENT');

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "ConversationStatus" ADD VALUE 'PENDING';
ALTER TYPE "ConversationStatus" ADD VALUE 'RESOLVED';

-- AlterTable
ALTER TABLE "conversations" ADD COLUMN     "first_human_response_ms" INTEGER,
ADD COLUMN     "last_human_outbound_at" TIMESTAMPTZ(6),
ADD COLUMN     "last_human_response_ms" INTEGER,
ADD COLUMN     "last_outbound_at" TIMESTAMPTZ(6),
ADD COLUMN     "priority" "ConversationPriority" NOT NULL DEFAULT 'NORMAL',
ADD COLUMN     "status_changed_at" TIMESTAMPTZ(6);

-- CreateTable
CREATE TABLE "contact_tags" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "name" VARCHAR(60) NOT NULL,
    "description" VARCHAR(300),
    "color" VARCHAR(20) NOT NULL DEFAULT 'neutral',
    "created_by_user_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "contact_tags_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "contact_tag_assignments" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "contact_id" UUID NOT NULL,
    "tag_id" UUID NOT NULL,
    "created_by_user_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "contact_tag_assignments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "internal_notes" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "conversation_id" UUID NOT NULL,
    "contact_id" UUID NOT NULL,
    "author_user_id" UUID,
    "body" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "deleted_at" TIMESTAMPTZ(6),

    CONSTRAINT "internal_notes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "saved_replies" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "title" VARCHAR(120) NOT NULL,
    "body" TEXT NOT NULL,
    "shortcut" VARCHAR(40),
    "created_by_user_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "saved_replies_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "contact_tags_organization_id_company_id_idx" ON "contact_tags"("organization_id", "company_id");

-- CreateIndex
CREATE UNIQUE INDEX "contact_tags_organization_id_company_id_name_key" ON "contact_tags"("organization_id", "company_id", "name");

-- CreateIndex
CREATE UNIQUE INDEX "contact_tags_organization_id_company_id_id_key" ON "contact_tags"("organization_id", "company_id", "id");

-- CreateIndex
CREATE INDEX "contact_tag_assignments_organization_id_company_id_tag_id_idx" ON "contact_tag_assignments"("organization_id", "company_id", "tag_id");

-- CreateIndex
CREATE INDEX "contact_tag_assignments_organization_id_company_id_contact__idx" ON "contact_tag_assignments"("organization_id", "company_id", "contact_id");

-- CreateIndex
CREATE UNIQUE INDEX "contact_tag_assignments_contact_id_tag_id_key" ON "contact_tag_assignments"("contact_id", "tag_id");

-- CreateIndex
CREATE INDEX "internal_notes_organization_id_company_id_conversation_id_c_idx" ON "internal_notes"("organization_id", "company_id", "conversation_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "saved_replies_organization_id_company_id_idx" ON "saved_replies"("organization_id", "company_id");

-- CreateIndex
CREATE UNIQUE INDEX "saved_replies_organization_id_company_id_title_key" ON "saved_replies"("organization_id", "company_id", "title");

-- CreateIndex
CREATE UNIQUE INDEX "saved_replies_organization_id_company_id_shortcut_key" ON "saved_replies"("organization_id", "company_id", "shortcut");

-- CreateIndex
CREATE INDEX "conversations_organization_id_company_id_archived_at_status_idx" ON "conversations"("organization_id", "company_id", "archived_at", "status", "last_message_at" DESC);

-- CreateIndex
CREATE INDEX "conversations_organization_id_company_id_archived_at_priori_idx" ON "conversations"("organization_id", "company_id", "archived_at", "priority", "last_message_at" DESC);

-- CreateIndex
CREATE INDEX "conversations_organization_id_company_id_archived_at_unread_idx" ON "conversations"("organization_id", "company_id", "archived_at", "unread_count");

-- AddForeignKey
ALTER TABLE "contact_tags" ADD CONSTRAINT "contact_tags_organization_id_company_id_fkey" FOREIGN KEY ("organization_id", "company_id") REFERENCES "companies"("organization_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "contact_tags" ADD CONSTRAINT "contact_tags_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "contact_tag_assignments" ADD CONSTRAINT "contact_tag_assignments_organization_id_company_id_contact_fkey" FOREIGN KEY ("organization_id", "company_id", "contact_id") REFERENCES "contacts"("organization_id", "company_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "contact_tag_assignments" ADD CONSTRAINT "contact_tag_assignments_organization_id_company_id_tag_id_fkey" FOREIGN KEY ("organization_id", "company_id", "tag_id") REFERENCES "contact_tags"("organization_id", "company_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "contact_tag_assignments" ADD CONSTRAINT "contact_tag_assignments_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "internal_notes" ADD CONSTRAINT "internal_notes_organization_id_company_id_fkey" FOREIGN KEY ("organization_id", "company_id") REFERENCES "companies"("organization_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "internal_notes" ADD CONSTRAINT "internal_notes_organization_id_company_id_conversation_id_fkey" FOREIGN KEY ("organization_id", "company_id", "conversation_id") REFERENCES "conversations"("organization_id", "company_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "internal_notes" ADD CONSTRAINT "internal_notes_organization_id_company_id_contact_id_fkey" FOREIGN KEY ("organization_id", "company_id", "contact_id") REFERENCES "contacts"("organization_id", "company_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "internal_notes" ADD CONSTRAINT "internal_notes_author_user_id_fkey" FOREIGN KEY ("author_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "saved_replies" ADD CONSTRAINT "saved_replies_organization_id_company_id_fkey" FOREIGN KEY ("organization_id", "company_id") REFERENCES "companies"("organization_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "saved_replies" ADD CONSTRAINT "saved_replies_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

