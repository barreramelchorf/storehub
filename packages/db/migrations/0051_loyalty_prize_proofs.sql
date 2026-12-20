-- One-use prize proofs (SEC-005/SEC-024, DC-2, owner decision D-4).
-- A prize in a Point sale is redeemed with a signed scan receipt of the card's QR (valid 24 h). Nothing stopped the same
-- receipt from being used in several sales. Each receipt is identified by (card, the server time it was signed); the
-- first sale that claims it inserts a row, and the unique index makes every later claim fail atomically (no
-- read-then-write). `claimed_by` is the Point order id, so a retry of the SAME order finds its own claim and goes on.
-- Additive: a new empty table, no rewrite of existing data.
CREATE TABLE IF NOT EXISTS loyalty_prize_proofs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  card_id uuid NOT NULL REFERENCES loyalty_cards(id) ON DELETE CASCADE,
  scanned_at_ms bigint NOT NULL,
  claimed_by text NOT NULL,
  created_at timestamp NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS loyalty_prize_proofs_card_scan_unique ON loyalty_prize_proofs (card_id, scanned_at_ms);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS loyalty_prize_proofs_tenant_idx ON loyalty_prize_proofs (tenant_id);
