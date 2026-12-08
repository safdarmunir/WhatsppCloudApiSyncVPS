-- CreateEnum
CREATE TYPE "AiAgentStatus" AS ENUM ('DRAFT', 'ACTIVE', 'PAUSED');

-- CreateEnum
CREATE TYPE "AiProviderName" AS ENUM ('OPENAI', 'ANTHROPIC', 'GEMINI');

-- CreateEnum
CREATE TYPE "AiProviderConnectionStatus" AS ENUM ('NOT_CONFIGURED', 'CONNECTED', 'ERROR');

-- CreateEnum
CREATE TYPE "KnowledgeSourceType" AS ENUM ('TEXT', 'FAQ', 'PDF');

-- CreateEnum
CREATE TYPE "KnowledgeSourceStatus" AS ENUM ('PROCESSING', 'READY', 'FAILED');

-- CreateEnum
CREATE TYPE "AiHandoverState" AS ENUM ('AI', 'HUMAN', 'PAUSED');

-- CreateEnum
CREATE TYPE "AiGenerationStatus" AS ENUM ('PENDING', 'REPLIED', 'HANDOVER', 'NO_REPLY', 'FAILED', 'SKIPPED');

-- CreateEnum
CREATE TYPE "AiTone" AS ENUM ('PROFESSIONAL', 'FRIENDLY', 'CONCISE', 'CUSTOM');

-- AlterTable
ALTER TABLE "plans" ADD COLUMN     "ai_agent_enabled" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "ai_agents" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "name" VARCHAR(120) NOT NULL,
    "description" TEXT,
    "status" "AiAgentStatus" NOT NULL DEFAULT 'DRAFT',
    "system_instructions" TEXT NOT NULL DEFAULT '',
    "tone" "AiTone" NOT NULL DEFAULT 'PROFESSIONAL',
    "fallback_message" TEXT NOT NULL DEFAULT '',
    "auto_reply_enabled" BOOLEAN NOT NULL DEFAULT true,
    "handover_enabled" BOOLEAN NOT NULL DEFAULT true,
    "max_context_messages" INTEGER NOT NULL DEFAULT 10,
    "created_by_user_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "ai_agents_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ai_provider_configs" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "provider" "AiProviderName" NOT NULL,
    "model" VARCHAR(120) NOT NULL,
    "encrypted_api_key" TEXT,
    "api_key_encryption_metadata" JSONB,
    "api_key_masked_hint" VARCHAR(20),
    "status" "AiProviderConnectionStatus" NOT NULL DEFAULT 'NOT_CONFIGURED',
    "last_verified_at" TIMESTAMPTZ(6),
    "last_error_code" VARCHAR(80),
    "created_by_user_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "ai_provider_configs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "knowledge_sources" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "agent_id" UUID NOT NULL,
    "type" "KnowledgeSourceType" NOT NULL,
    "title" VARCHAR(200) NOT NULL,
    "status" "KnowledgeSourceStatus" NOT NULL DEFAULT 'PROCESSING',
    "content" TEXT NOT NULL DEFAULT '',
    "original_filename" VARCHAR(255),
    "byte_size" INTEGER,
    "error_message" VARCHAR(300),
    "created_by_user_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "knowledge_sources_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "knowledge_chunks" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "agent_id" UUID NOT NULL,
    "source_id" UUID NOT NULL,
    "position" INTEGER NOT NULL,
    "content" TEXT NOT NULL,
    "heading" VARCHAR(200),
    "search_vector" tsvector,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "knowledge_chunks_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ai_conversation_states" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "conversation_id" UUID NOT NULL,
    "agent_id" UUID,
    "ai_enabled" BOOLEAN NOT NULL DEFAULT true,
    "handover_state" "AiHandoverState" NOT NULL DEFAULT 'AI',
    "last_ai_message_at" TIMESTAMPTZ(6),
    "handover_at" TIMESTAMPTZ(6),
    "handover_reason" VARCHAR(120),
    "handover_by_user_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "ai_conversation_states_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ai_generations" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "agent_id" UUID NOT NULL,
    "conversation_id" UUID,
    "contact_id" UUID,
    "inbound_message_id" UUID,
    "outbound_message_id" UUID,
    "automation_step_run_id" UUID,
    "status" "AiGenerationStatus" NOT NULL DEFAULT 'PENDING',
    "action" VARCHAR(16),
    "provider" VARCHAR(40) NOT NULL,
    "model" VARCHAR(120) NOT NULL,
    "input_preview" VARCHAR(500),
    "output_preview" VARCHAR(1000),
    "prompt_tokens" INTEGER,
    "completion_tokens" INTEGER,
    "total_tokens" INTEGER,
    "latency_ms" INTEGER,
    "error_code" VARCHAR(80),
    "error_message" VARCHAR(300),
    "attempt" INTEGER NOT NULL DEFAULT 1,
    "handed_over" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completed_at" TIMESTAMPTZ(6),
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "ai_generations_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ai_agents_organization_id_company_id_status_idx" ON "ai_agents"("organization_id", "company_id", "status");

-- CreateIndex
CREATE UNIQUE INDEX "ai_agents_organization_id_company_id_key" ON "ai_agents"("organization_id", "company_id");

-- CreateIndex
CREATE UNIQUE INDEX "ai_agents_organization_id_company_id_id_key" ON "ai_agents"("organization_id", "company_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "ai_provider_configs_organization_id_company_id_key" ON "ai_provider_configs"("organization_id", "company_id");

-- CreateIndex
CREATE INDEX "knowledge_sources_organization_id_company_id_agent_id_idx" ON "knowledge_sources"("organization_id", "company_id", "agent_id");

-- CreateIndex
CREATE INDEX "knowledge_chunks_organization_id_company_id_agent_id_idx" ON "knowledge_chunks"("organization_id", "company_id", "agent_id");

-- CreateIndex
CREATE INDEX "knowledge_chunks_search_vector_idx" ON "knowledge_chunks" USING GIN ("search_vector");

-- CreateIndex
CREATE UNIQUE INDEX "knowledge_chunks_source_id_position_key" ON "knowledge_chunks"("source_id", "position");

-- CreateIndex
CREATE INDEX "ai_conversation_states_organization_id_company_id_handover__idx" ON "ai_conversation_states"("organization_id", "company_id", "handover_state");

-- CreateIndex
CREATE UNIQUE INDEX "ai_conversation_states_organization_id_company_id_conversat_key" ON "ai_conversation_states"("organization_id", "company_id", "conversation_id");

-- CreateIndex
CREATE INDEX "ai_generations_organization_id_company_id_created_at_idx" ON "ai_generations"("organization_id", "company_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "ai_generations_status_created_at_idx" ON "ai_generations"("status", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "ai_generations_agent_id_inbound_message_id_key" ON "ai_generations"("agent_id", "inbound_message_id");

-- AddForeignKey
ALTER TABLE "ai_agents" ADD CONSTRAINT "ai_agents_organization_id_company_id_fkey" FOREIGN KEY ("organization_id", "company_id") REFERENCES "companies"("organization_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_agents" ADD CONSTRAINT "ai_agents_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_provider_configs" ADD CONSTRAINT "ai_provider_configs_organization_id_company_id_fkey" FOREIGN KEY ("organization_id", "company_id") REFERENCES "companies"("organization_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_provider_configs" ADD CONSTRAINT "ai_provider_configs_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "knowledge_sources" ADD CONSTRAINT "knowledge_sources_organization_id_company_id_fkey" FOREIGN KEY ("organization_id", "company_id") REFERENCES "companies"("organization_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "knowledge_sources" ADD CONSTRAINT "knowledge_sources_organization_id_company_id_agent_id_fkey" FOREIGN KEY ("organization_id", "company_id", "agent_id") REFERENCES "ai_agents"("organization_id", "company_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "knowledge_chunks" ADD CONSTRAINT "knowledge_chunks_source_id_fkey" FOREIGN KEY ("source_id") REFERENCES "knowledge_sources"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_conversation_states" ADD CONSTRAINT "ai_conversation_states_organization_id_company_id_fkey" FOREIGN KEY ("organization_id", "company_id") REFERENCES "companies"("organization_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_conversation_states" ADD CONSTRAINT "ai_conversation_states_organization_id_company_id_conversa_fkey" FOREIGN KEY ("organization_id", "company_id", "conversation_id") REFERENCES "conversations"("organization_id", "company_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_conversation_states" ADD CONSTRAINT "ai_conversation_states_handover_by_user_id_fkey" FOREIGN KEY ("handover_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey

-- AddForeignKey
ALTER TABLE "ai_generations" ADD CONSTRAINT "ai_generations_organization_id_company_id_fkey" FOREIGN KEY ("organization_id", "company_id") REFERENCES "companies"("organization_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_generations" ADD CONSTRAINT "ai_generations_organization_id_company_id_agent_id_fkey" FOREIGN KEY ("organization_id", "company_id", "agent_id") REFERENCES "ai_agents"("organization_id", "company_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

