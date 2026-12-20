-- Drops `users_tenant_username_unique` (tenant_id, username) WHERE username IS NOT NULL.
-- Why: production had this index but no migration ever created it (it was made by hand in the database, found by
-- comparing production against staging, 2026-12). It is redundant: 0046 creates `users_tenant_username_lower_unique`
-- (tenant_id, lower(username)), which is stricter (ignores case), so anything the old index rejected is still rejected.
-- Idempotent: staging and fresh databases never had it, so there DROP IF EXISTS does nothing.
-- Check before applying (read only): both indexes exist in production and the lower() one is valid:
--   SELECT indexrelid::regclass, indisvalid FROM pg_index WHERE indexrelid::regclass::text IN
--     ('users_tenant_username_unique', 'users_tenant_username_lower_unique');
-- Schema changes are made only through migrations; see scripts/schema-drift.mjs.
DROP INDEX IF EXISTS users_tenant_username_unique;
--> statement-breakpoint
-- Second hand-made drift found the same way: production has `users.username` as varchar(100), while migration 0046
-- and staging have `text` (schema.ts says text). varchar -> text is binary compatible in Postgres, so the table is not
-- rewritten; only the expression index users_tenant_username_lower_unique is rebuilt (it loses the `::text` cast and
-- ends up identical to the migrations' definition). Tested on postgres:17.12. Where the column is already text
-- (staging, fresh databases) it is a no-op.
-- Production check (read only): max(length(username)) was 13 across 15 users, so nothing is truncated or lost.
ALTER TABLE users ALTER COLUMN username TYPE text;
