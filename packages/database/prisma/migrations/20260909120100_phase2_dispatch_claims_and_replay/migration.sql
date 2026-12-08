-- Phase 2 (data integrity / queue reliability) — additive columns + indexes.
--
-- Purely additive: no column is dropped, no type narrowed, no existing row
-- rewritten. Every new column is nullable or carries a DEFAULT, so this
-- deploys against a populated table without a rewrite and without downtime.
-- The enum values these columns rely on were committed in the preceding
-- 20260909120000_phase2_enum_values migration.

-- ---------------------------------------------------------------------------
-- campaigns: dispatch generation (fencing token) + liveness heartbeat
-- ---------------------------------------------------------------------------
-- dispatch_run_id fences the tick chain: a queued tick carries the generation
-- it was created under and no-ops when it no longer matches, so pause/resume,
-- unschedule/reschedule and retry-while-running cannot run two chains at once.
ALTER TABLE "campaigns" ADD COLUMN "dispatch_run_id" UUID;
-- last_tick_at lets the recovery sweeper find campaigns whose chain died.
ALTER TABLE "campaigns" ADD COLUMN "last_tick_at" TIMESTAMPTZ(6);

-- ---------------------------------------------------------------------------
-- campaign_recipients: atomic claim / lease
-- ---------------------------------------------------------------------------
ALTER TABLE "campaign_recipients" ADD COLUMN "claimed_at" TIMESTAMPTZ(6);
ALTER TABLE "campaign_recipients" ADD COLUMN "claim_token" UUID;
ALTER TABLE "campaign_recipients" ADD COLUMN "attempt_count" INTEGER NOT NULL DEFAULT 0;

-- ---------------------------------------------------------------------------
-- meta_webhook_events: durable replay bookkeeping
-- ---------------------------------------------------------------------------
ALTER TABLE "meta_webhook_events" ADD COLUMN "attempt_count" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "meta_webhook_events" ADD COLUMN "next_attempt_at" TIMESTAMPTZ(6);
ALTER TABLE "meta_webhook_events" ADD COLUMN "last_attempt_at" TIMESTAMPTZ(6);

-- Backfill: events already recorded as FAILED before this migration have
-- never been through the replay path. Make them eligible for one sweep so
-- historically-lost inbound events are recovered rather than stranded.
UPDATE "meta_webhook_events"
   SET "next_attempt_at" = NOW()
 WHERE "status" = 'FAILED' AND "next_attempt_at" IS NULL;

-- ---------------------------------------------------------------------------
-- Indexes
-- ---------------------------------------------------------------------------
-- Sweeper scan: live campaigns whose chain has gone quiet. Deliberately not
-- tenant-leading — this is a platform-wide maintenance job, not a user query.
CREATE INDEX "campaigns_status_last_tick_at_idx" ON "campaigns"("status", "last_tick_at");

-- Claim query's expired-lease branch, kept tenant-leading like every other
-- request-path index on this table.
CREATE INDEX "campaign_recipients_claim_lease_idx"
    ON "campaign_recipients"("organization_id", "company_id", "campaign_id", "status", "claimed_at");

-- Replay sweep: FAILED events whose backoff has elapsed.
CREATE INDEX "meta_webhook_events_status_next_attempt_at_idx"
    ON "meta_webhook_events"("status", "next_attempt_at");
