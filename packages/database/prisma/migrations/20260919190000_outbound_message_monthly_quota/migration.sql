-- CreateTable
CREATE TABLE "outbound_message_usage_periods" (
    "organization_id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "period_start" DATE NOT NULL,
    "reserved_count" INTEGER NOT NULL DEFAULT 0,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "outbound_message_usage_periods_pkey" PRIMARY KEY ("organization_id","company_id","period_start")
);

-- AddForeignKey
ALTER TABLE "outbound_message_usage_periods" ADD CONSTRAINT "outbound_message_usage_periods_organization_id_company_id_fkey" FOREIGN KEY ("organization_id", "company_id") REFERENCES "companies"("organization_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

