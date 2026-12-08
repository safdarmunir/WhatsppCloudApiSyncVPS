-- Super Admin can archive inactive / never-subscribed workspaces.
-- Additive and nullable: existing rows are untouched (NULL = not archived).
ALTER TABLE "companies" ADD COLUMN "archived_at" TIMESTAMPTZ(6);
