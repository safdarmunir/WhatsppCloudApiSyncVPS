-- Step 7: Team Member Management. Adds an optional mobile number to users
-- — E.164 format, validated at the API layer. Nullable, no backfill: every
-- existing row is valid as-is (NULL) the instant this column exists.

-- AlterTable
ALTER TABLE "users" ADD COLUMN     "phone" VARCHAR(40);
