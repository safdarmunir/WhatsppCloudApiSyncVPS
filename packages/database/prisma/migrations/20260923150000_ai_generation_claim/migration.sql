-- One executor per generation: the claim column the conditional UPDATE in
-- AiResponseService takes before any provider call or send.
ALTER TABLE "ai_generations" ADD COLUMN "claimed_at" TIMESTAMPTZ(6);
