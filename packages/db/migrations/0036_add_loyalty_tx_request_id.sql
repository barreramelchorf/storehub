-- Idempotency key for loyalty movements created from the panel (first use: prize redemptions). The client sends a
-- random UUID per attempt; a retry or a double tap with the same key cannot create a second movement.
-- Existing rows keep NULL (the unique index ignores NULLs). Idempotent.
ALTER TABLE loyalty_transactions ADD COLUMN IF NOT EXISTS request_id uuid;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS loyalty_transactions_request_id_unique ON loyalty_transactions (request_id) WHERE request_id IS NOT NULL;
