-- CreateEnum
CREATE TYPE "Currency" AS ENUM ('USD', 'PKR');

-- AlterTable
-- Every existing row (including Enterprise, which stays USD) is correctly
-- backfilled by this default — no manual data fix-up needed. Starter/
-- Professional/Business are then moved to PKR by re-running the plan seed
-- (see packages/database/src/seed-plans.ts), not by this migration.
ALTER TABLE "plans" ADD COLUMN "currency" "Currency" NOT NULL DEFAULT 'USD';
