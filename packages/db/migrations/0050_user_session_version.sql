-- Session version per user (SEC-015, owner decision D-14). Every token carries the version it was issued with (`pv`);
-- the API refuses a token whose version differs from this column. A password change or reset, a deactivation and
-- "cerrar todas mis sesiones" add 1, which ends every session of that user at once.
-- Existing tokens have no `pv`; the API reads that as 0, which equals this default, so nobody is logged out by the deploy.
-- Additive and idempotent. PostgreSQL 11+ stores a constant DEFAULT in the catalog (no table rewrite, no row scan);
-- the ALTER only takes a very short ACCESS EXCLUSIVE lock on `users`.
ALTER TABLE users ADD COLUMN IF NOT EXISTS session_version integer NOT NULL DEFAULT 0;
