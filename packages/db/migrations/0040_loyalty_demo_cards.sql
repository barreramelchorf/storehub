-- Landing demo (.kiro/specs/landing.md): cards of the demo store live 24 h. NULL on every real card.
-- demo_expires_at: when the demo card expires (the worker voids it, then deletes it).
-- demo_token_hash: SHA-256 of the token given to the visitor's browser when the card is created.
-- Both columns are nullable with no default, so existing rows and real cards are untouched. Idempotent.
ALTER TABLE loyalty_cards ADD COLUMN IF NOT EXISTS demo_expires_at timestamp;
--> statement-breakpoint
ALTER TABLE loyalty_cards ADD COLUMN IF NOT EXISTS demo_token_hash text;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS loyalty_cards_demo_expires_idx ON loyalty_cards (demo_expires_at) WHERE demo_expires_at IS NOT NULL;
