-- CreateTable
CREATE TABLE "outbound_quota_allowances" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "period_start" DATE,
    "additional_messages" INTEGER NOT NULL,
    "reason" TEXT NOT NULL,
    "granted_by_user_id" UUID NOT NULL,
    "granted_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "revoked_at" TIMESTAMPTZ(6),
    "revoked_by_user_id" UUID,
    "revoke_reason" TEXT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "outbound_quota_allowances_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "outbound_quota_allowances_organization_id_company_id_revoke_idx" ON "outbound_quota_allowances"("organization_id", "company_id", "revoked_at", "period_start");

-- AddForeignKey
ALTER TABLE "outbound_quota_allowances" ADD CONSTRAINT "outbound_quota_allowances_organization_id_company_id_fkey" FOREIGN KEY ("organization_id", "company_id") REFERENCES "companies"("organization_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "outbound_quota_allowances" ADD CONSTRAINT "outbound_quota_allowances_granted_by_user_id_fkey" FOREIGN KEY ("granted_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "outbound_quota_allowances" ADD CONSTRAINT "outbound_quota_allowances_revoked_by_user_id_fkey" FOREIGN KEY ("revoked_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

