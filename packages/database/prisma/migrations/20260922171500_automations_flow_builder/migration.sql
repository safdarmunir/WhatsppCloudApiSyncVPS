-- CreateEnum
CREATE TYPE "AutomationStatus" AS ENUM ('DRAFT', 'ACTIVE', 'PAUSED', 'ARCHIVED');

-- CreateEnum
CREATE TYPE "AutomationRunStatus" AS ENUM ('RUNNING', 'WAITING', 'COMPLETED', 'FAILED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "AutomationStepStatus" AS ENUM ('RUNNING', 'COMPLETED', 'FAILED', 'SKIPPED');

-- CreateEnum
CREATE TYPE "AutomationNodeType" AS ENUM ('TRIGGER_MESSAGE_RECEIVED', 'CONDITION_MESSAGE_TEXT', 'ACTION_SEND_TEXT', 'ACTION_SEND_TEMPLATE', 'ACTION_DELAY', 'ACTION_WEBHOOK');

-- CreateTable
CREATE TABLE "automations" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "name" VARCHAR(120) NOT NULL,
    "description" TEXT,
    "status" "AutomationStatus" NOT NULL DEFAULT 'DRAFT',
    "draft_graph" JSONB NOT NULL,
    "published_version_id" UUID,
    "created_by_user_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "automations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "automation_versions" (
    "id" UUID NOT NULL,
    "automation_id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "version" INTEGER NOT NULL,
    "graph_definition" JSONB NOT NULL,
    "published_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "published_by_user_id" UUID,

    CONSTRAINT "automation_versions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "automation_runs" (
    "id" UUID NOT NULL,
    "automation_id" UUID NOT NULL,
    "automation_version_id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "contact_id" UUID,
    "conversation_id" UUID,
    "trigger_message_id" UUID,
    "trigger_text" TEXT,
    "status" "AutomationRunStatus" NOT NULL DEFAULT 'RUNNING',
    "current_node_id" VARCHAR(64),
    "steps_executed" INTEGER NOT NULL DEFAULT 0,
    "resume_at" TIMESTAMPTZ(6),
    "claimed_at" TIMESTAMPTZ(6),
    "claim_token" UUID,
    "error_code" VARCHAR(80),
    "error_message" VARCHAR(300),
    "started_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completed_at" TIMESTAMPTZ(6),
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "automation_runs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "automation_step_runs" (
    "id" UUID NOT NULL,
    "automation_run_id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "node_id" VARCHAR(64) NOT NULL,
    "node_type" "AutomationNodeType" NOT NULL,
    "status" "AutomationStepStatus" NOT NULL DEFAULT 'RUNNING',
    "attempt" INTEGER NOT NULL DEFAULT 1,
    "branch" VARCHAR(8),
    "output" JSONB,
    "error_code" VARCHAR(80),
    "error_message" VARCHAR(300),
    "started_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completed_at" TIMESTAMPTZ(6),
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "automation_step_runs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "automations_published_version_id_key" ON "automations"("published_version_id");

-- CreateIndex
CREATE INDEX "automations_organization_id_company_id_status_idx" ON "automations"("organization_id", "company_id", "status");

-- CreateIndex
CREATE UNIQUE INDEX "automations_organization_id_company_id_id_key" ON "automations"("organization_id", "company_id", "id");

-- CreateIndex
CREATE INDEX "automation_versions_organization_id_company_id_idx" ON "automation_versions"("organization_id", "company_id");

-- CreateIndex
CREATE UNIQUE INDEX "automation_versions_automation_id_version_key" ON "automation_versions"("automation_id", "version");

-- CreateIndex
CREATE INDEX "automation_runs_organization_id_company_id_automation_id_st_idx" ON "automation_runs"("organization_id", "company_id", "automation_id", "started_at" DESC);

-- CreateIndex
CREATE INDEX "automation_runs_status_resume_at_idx" ON "automation_runs"("status", "resume_at");

-- CreateIndex
CREATE UNIQUE INDEX "automation_runs_automation_id_trigger_message_id_key" ON "automation_runs"("automation_id", "trigger_message_id");

-- CreateIndex
CREATE INDEX "automation_step_runs_organization_id_company_id_idx" ON "automation_step_runs"("organization_id", "company_id");

-- CreateIndex
CREATE UNIQUE INDEX "automation_step_runs_automation_run_id_node_id_key" ON "automation_step_runs"("automation_run_id", "node_id");

-- AddForeignKey
ALTER TABLE "automations" ADD CONSTRAINT "automations_organization_id_company_id_fkey" FOREIGN KEY ("organization_id", "company_id") REFERENCES "companies"("organization_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "automations" ADD CONSTRAINT "automations_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "automations" ADD CONSTRAINT "automations_published_version_id_fkey" FOREIGN KEY ("published_version_id") REFERENCES "automation_versions"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "automation_versions" ADD CONSTRAINT "automation_versions_automation_id_fkey" FOREIGN KEY ("automation_id") REFERENCES "automations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "automation_versions" ADD CONSTRAINT "automation_versions_published_by_user_id_fkey" FOREIGN KEY ("published_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "automation_runs" ADD CONSTRAINT "automation_runs_automation_id_fkey" FOREIGN KEY ("automation_id") REFERENCES "automations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "automation_runs" ADD CONSTRAINT "automation_runs_automation_version_id_fkey" FOREIGN KEY ("automation_version_id") REFERENCES "automation_versions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "automation_runs" ADD CONSTRAINT "automation_runs_organization_id_company_id_fkey" FOREIGN KEY ("organization_id", "company_id") REFERENCES "companies"("organization_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "automation_step_runs" ADD CONSTRAINT "automation_step_runs_automation_run_id_fkey" FOREIGN KEY ("automation_run_id") REFERENCES "automation_runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

