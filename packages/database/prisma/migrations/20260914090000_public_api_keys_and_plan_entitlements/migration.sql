-- AlterTable
ALTER TABLE "plans" ADD COLUMN     "api_access_enabled" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "monthly_api_request_limit" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "webhook_subscription_limit" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "webhooks_enabled" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "api_keys" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "name" VARCHAR(100) NOT NULL,
    "key_prefix" VARCHAR(24) NOT NULL,
    "key_hash" CHAR(64) NOT NULL,
    "scopes" TEXT[],
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "expires_at" TIMESTAMPTZ(6),
    "last_used_at" TIMESTAMPTZ(6),
    "rotated_at" TIMESTAMPTZ(6),
    "revoked_at" TIMESTAMPTZ(6),
    "created_by_user_id" UUID,
    "revoked_by_user_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "api_keys_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "api_idempotency_keys" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "api_key_id" UUID,
    "idempotency_key" VARCHAR(255) NOT NULL,
    "operation" VARCHAR(60) NOT NULL,
    "request_hash" CHAR(64) NOT NULL,
    "client_request_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "api_idempotency_keys_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "api_usage_periods" (
    "organization_id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "period_start" DATE NOT NULL,
    "request_count" INTEGER NOT NULL DEFAULT 0,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "api_usage_periods_pkey" PRIMARY KEY ("organization_id","company_id","period_start")
);

-- CreateIndex
CREATE UNIQUE INDEX "api_keys_key_hash_key" ON "api_keys"("key_hash");

-- CreateIndex
CREATE INDEX "api_keys_organization_id_company_id_created_at_idx" ON "api_keys"("organization_id", "company_id", "created_at" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "api_keys_organization_id_company_id_id_key" ON "api_keys"("organization_id", "company_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "api_idempotency_keys_organization_id_company_id_idempotency_key" ON "api_idempotency_keys"("organization_id", "company_id", "idempotency_key");

-- CreateIndex
CREATE INDEX "contacts_organization_id_company_id_created_at_id_idx" ON "contacts"("organization_id", "company_id", "created_at" DESC, "id" DESC);

-- CreateIndex
CREATE INDEX "conversations_organization_id_company_id_created_at_id_idx" ON "conversations"("organization_id", "company_id", "created_at" DESC, "id" DESC);

-- AddForeignKey
ALTER TABLE "api_keys" ADD CONSTRAINT "api_keys_organization_id_company_id_fkey" FOREIGN KEY ("organization_id", "company_id") REFERENCES "companies"("organization_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "api_keys" ADD CONSTRAINT "api_keys_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "api_keys" ADD CONSTRAINT "api_keys_revoked_by_user_id_fkey" FOREIGN KEY ("revoked_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "api_idempotency_keys" ADD CONSTRAINT "api_idempotency_keys_organization_id_company_id_fkey" FOREIGN KEY ("organization_id", "company_id") REFERENCES "companies"("organization_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "api_idempotency_keys" ADD CONSTRAINT "api_idempotency_keys_organization_id_company_id_api_key_id_fkey" FOREIGN KEY ("organization_id", "company_id", "api_key_id") REFERENCES "api_keys"("organization_id", "company_id", "id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "api_usage_periods" ADD CONSTRAINT "api_usage_periods_organization_id_company_id_fkey" FOREIGN KEY ("organization_id", "company_id") REFERENCES "companies"("organization_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

