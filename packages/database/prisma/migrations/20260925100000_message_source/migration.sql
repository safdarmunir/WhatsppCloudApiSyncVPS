-- Durable outbound message origin. Additive only: a new enum and a nullable
-- column with no default, so existing rows stay valid and untouched (a
-- metadata-only change in PostgreSQL — no table rewrite). History is
-- deliberately not backfilled: rows created before this column stay NULL and
-- analytics attributes them from existing relationships instead.

-- CreateEnum
CREATE TYPE "MessageSource" AS ENUM ('HUMAN_INBOX', 'AI_AGENT', 'AUTOMATION', 'CAMPAIGN', 'PUBLIC_API', 'SYSTEM', 'OTHER');

-- AlterTable
ALTER TABLE "messages" ADD COLUMN     "source" "MessageSource";
