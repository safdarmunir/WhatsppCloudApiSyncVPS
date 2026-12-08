-- Step 1 of WhatsApp media support: data-model prep only. No webhook, Meta
-- media API, or UI code reads/writes any of this yet — inbound media
-- messages still land as MessageType.UNKNOWN until that follow-up work
-- lands. Every new column is nullable, so every existing TEXT/TEMPLATE/
-- UNKNOWN row is valid as-is with no backfill required.

-- AlterEnum
-- Adding enum values is backward-compatible: existing TEXT/TEMPLATE/UNKNOWN
-- rows are untouched, and nothing in this migration's DDL references the
-- new values (so it's safe to run inside Prisma's single-transaction
-- migration, unlike 20260802100000_admin_approval_enum_values which had to
-- be split because a later statement set a DEFAULT using the new value).
ALTER TYPE "MessageType" ADD VALUE 'IMAGE';
ALTER TYPE "MessageType" ADD VALUE 'VIDEO';
ALTER TYPE "MessageType" ADD VALUE 'AUDIO';
ALTER TYPE "MessageType" ADD VALUE 'DOCUMENT';

-- AlterTable
ALTER TABLE "messages" ADD COLUMN "media_id" VARCHAR(128);
ALTER TABLE "messages" ADD COLUMN "mime_type" VARCHAR(120);
ALTER TABLE "messages" ADD COLUMN "filename" VARCHAR(255);
ALTER TABLE "messages" ADD COLUMN "caption" TEXT;
