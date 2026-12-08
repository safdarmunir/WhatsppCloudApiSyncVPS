-- Campaign tick enqueue failures become durable and recoverable.
--
-- Purely additive: one nullable column, no rewrite, no existing row changed.
-- Set when the BullMQ tick for the campaign's current dispatch run could not
-- be created; the recovery sweeper re-enqueues such campaigns on its next
-- pass instead of waiting for them to look stalled.

ALTER TABLE "campaigns" ADD COLUMN "dispatch_enqueue_failed_at" TIMESTAMPTZ(6);
