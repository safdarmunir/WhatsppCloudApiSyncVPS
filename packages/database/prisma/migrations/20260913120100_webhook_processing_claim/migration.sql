-- Webhook stranded-event recovery — additive claim/lease columns.
--
-- Purely additive: both columns are nullable, no existing column is changed
-- and no payload is touched, so this deploys against a populated table
-- without a rewrite.

ALTER TABLE "meta_webhook_events" ADD COLUMN "claimed_at" TIMESTAMPTZ(6);
ALTER TABLE "meta_webhook_events" ADD COLUMN "claim_token" UUID;

-- Backfill: the previous replay sweep claimed an event by setting
-- next_attempt_at to NULL while leaving it FAILED. A process that died
-- mid-replay (or failed to record the outcome) therefore left the event
-- FAILED with no next_attempt_at, which no sweep ever selects again. Under
-- the new claim model a FAILED event always carries next_attempt_at, so any
-- such row is stranded — make it eligible for one more sweep.
--
-- Stranded RECEIVED rows need no backfill: the sweep now recovers them by
-- received_at age.
UPDATE "meta_webhook_events"
   SET "next_attempt_at" = NOW()
 WHERE "status" = 'FAILED'
   AND "next_attempt_at" IS NULL
   AND "attempt_count" < 5;
