-- Analytics & reporting: two additive indexes, no data change.
-- Every analytics report filters one workspace's rows by date; the existing
-- message index leads with conversation_id and the run index with
-- automation_id, so neither serves a workspace-wide date range.

-- CreateIndex
CREATE INDEX "messages_organization_id_company_id_created_at_idx" ON "messages"("organization_id", "company_id", "created_at");

-- CreateIndex
CREATE INDEX "automation_runs_organization_id_company_id_started_at_idx" ON "automation_runs"("organization_id", "company_id", "started_at");
