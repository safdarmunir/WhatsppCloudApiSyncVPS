-- CreateEnum
CREATE TYPE "OutboundWebhookDeliveryStatus" AS ENUM ('PENDING', 'PROCESSING', 'RETRYING', 'DELIVERED', 'FAILED', 'CANCELLED');

-- CreateTable
CREATE TABLE "outbound_webhook_subscriptions" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "url" VARCHAR(2048) NOT NULL,
    "description" VARCHAR(200),
    "secret_encrypted" TEXT NOT NULL,
    "secret_encryption_metadata" JSONB NOT NULL,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "subscribed_events" TEXT[],
    "secret_rotated_at" TIMESTAMPTZ(6),
    "deleted_at" TIMESTAMPTZ(6),
    "created_by_user_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "outbound_webhook_subscriptions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "outbound_webhook_events" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "event_type" VARCHAR(80) NOT NULL,
    "idempotency_key" VARCHAR(200) NOT NULL,
    "body" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "outbound_webhook_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "outbound_webhook_deliveries" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "event_id" UUID NOT NULL,
    "subscription_id" UUID NOT NULL,
    "status" "OutboundWebhookDeliveryStatus" NOT NULL DEFAULT 'PENDING',
    "attempt_count" INTEGER NOT NULL DEFAULT 0,
    "next_attempt_at" TIMESTAMPTZ(6),
    "last_attempt_at" TIMESTAMPTZ(6),
    "claimed_at" TIMESTAMPTZ(6),
    "claim_token" UUID,
    "response_status" INTEGER,
    "response_body_preview" VARCHAR(500),
    "last_error" VARCHAR(300),
    "delivered_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "outbound_webhook_deliveries_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "outbound_webhook_subscriptions_organization_id_company_id_i_idx" ON "outbound_webhook_subscriptions"("organization_id", "company_id", "is_active");

-- CreateIndex
CREATE UNIQUE INDEX "outbound_webhook_subscriptions_organization_id_company_id_i_key" ON "outbound_webhook_subscriptions"("organization_id", "company_id", "id");

-- CreateIndex
CREATE INDEX "outbound_webhook_events_organization_id_company_id_created__idx" ON "outbound_webhook_events"("organization_id", "company_id", "created_at" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "outbound_webhook_events_organization_id_company_id_id_key" ON "outbound_webhook_events"("organization_id", "company_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "outbound_webhook_events_organization_id_company_id_idempote_key" ON "outbound_webhook_events"("organization_id", "company_id", "idempotency_key");

-- CreateIndex
CREATE INDEX "outbound_webhook_deliveries_status_next_attempt_at_idx" ON "outbound_webhook_deliveries"("status", "next_attempt_at");

-- CreateIndex
CREATE INDEX "outbound_webhook_deliveries_organization_id_company_id_crea_idx" ON "outbound_webhook_deliveries"("organization_id", "company_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "outbound_webhook_deliveries_organization_id_company_id_subs_idx" ON "outbound_webhook_deliveries"("organization_id", "company_id", "subscription_id", "created_at" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "outbound_webhook_deliveries_event_id_subscription_id_key" ON "outbound_webhook_deliveries"("event_id", "subscription_id");

-- CreateIndex
CREATE UNIQUE INDEX "outbound_webhook_deliveries_organization_id_company_id_id_key" ON "outbound_webhook_deliveries"("organization_id", "company_id", "id");

-- AddForeignKey
ALTER TABLE "outbound_webhook_subscriptions" ADD CONSTRAINT "outbound_webhook_subscriptions_organization_id_company_id_fkey" FOREIGN KEY ("organization_id", "company_id") REFERENCES "companies"("organization_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "outbound_webhook_subscriptions" ADD CONSTRAINT "outbound_webhook_subscriptions_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "outbound_webhook_events" ADD CONSTRAINT "outbound_webhook_events_organization_id_company_id_fkey" FOREIGN KEY ("organization_id", "company_id") REFERENCES "companies"("organization_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "outbound_webhook_deliveries" ADD CONSTRAINT "outbound_webhook_deliveries_organization_id_company_id_fkey" FOREIGN KEY ("organization_id", "company_id") REFERENCES "companies"("organization_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "outbound_webhook_deliveries" ADD CONSTRAINT "outbound_webhook_deliveries_organization_id_company_id_eve_fkey" FOREIGN KEY ("organization_id", "company_id", "event_id") REFERENCES "outbound_webhook_events"("organization_id", "company_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "outbound_webhook_deliveries" ADD CONSTRAINT "outbound_webhook_deliveries_organization_id_company_id_sub_fkey" FOREIGN KEY ("organization_id", "company_id", "subscription_id") REFERENCES "outbound_webhook_subscriptions"("organization_id", "company_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

