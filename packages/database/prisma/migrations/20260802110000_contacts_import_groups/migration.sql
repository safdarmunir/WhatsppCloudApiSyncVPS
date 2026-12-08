-- AlterTable
ALTER TABLE "contacts" ADD COLUMN     "city" VARCHAR(120),
ADD COLUMN     "company_name" VARCHAR(200),
ADD COLUMN     "email" VARCHAR(320),
ADD COLUMN     "email_opted_out_at" TIMESTAMPTZ(6),
ADD COLUMN     "picture_url" TEXT,
ADD COLUMN     "whatsapp_opted_out_at" TIMESTAMPTZ(6);

-- CreateTable
CREATE TABLE "groups" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "name" VARCHAR(160) NOT NULL,
    "description" TEXT,
    "created_by_user_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "groups_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "contact_groups" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "contact_id" UUID NOT NULL,
    "group_id" UUID NOT NULL,
    "added_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "added_by_user_id" UUID,

    CONSTRAINT "contact_groups_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "groups_organization_id_company_id_idx" ON "groups"("organization_id", "company_id");

-- CreateIndex
CREATE UNIQUE INDEX "groups_organization_id_company_id_id_key" ON "groups"("organization_id", "company_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "groups_organization_id_company_id_name_key" ON "groups"("organization_id", "company_id", "name");

-- CreateIndex
CREATE INDEX "contact_groups_organization_id_company_id_group_id_idx" ON "contact_groups"("organization_id", "company_id", "group_id");

-- CreateIndex
CREATE INDEX "contact_groups_organization_id_company_id_contact_id_idx" ON "contact_groups"("organization_id", "company_id", "contact_id");

-- CreateIndex
CREATE UNIQUE INDEX "contact_groups_organization_id_company_id_contact_id_group__key" ON "contact_groups"("organization_id", "company_id", "contact_id", "group_id");

-- AddForeignKey
ALTER TABLE "groups" ADD CONSTRAINT "groups_organization_id_company_id_fkey" FOREIGN KEY ("organization_id", "company_id") REFERENCES "companies"("organization_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "groups" ADD CONSTRAINT "groups_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "contact_groups" ADD CONSTRAINT "contact_groups_organization_id_company_id_contact_id_fkey" FOREIGN KEY ("organization_id", "company_id", "contact_id") REFERENCES "contacts"("organization_id", "company_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "contact_groups" ADD CONSTRAINT "contact_groups_organization_id_company_id_group_id_fkey" FOREIGN KEY ("organization_id", "company_id", "group_id") REFERENCES "groups"("organization_id", "company_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "contact_groups" ADD CONSTRAINT "contact_groups_added_by_user_id_fkey" FOREIGN KEY ("added_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

