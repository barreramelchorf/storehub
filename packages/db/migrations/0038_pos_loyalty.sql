-- Loyalty in the point of sale (part 1, .kiro/specs/loyalty-pos.md): which cards were in each sale, the stamp each
-- one got, and a per-checkout key so a retried or double-clicked checkout cannot create a second sale. Idempotent.
ALTER TABLE sales ADD COLUMN IF NOT EXISTS client_request_id uuid;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS sales_client_request_id_unique ON sales (tenant_id, client_request_id) WHERE client_request_id IS NOT NULL;
--> statement-breakpoint
ALTER TABLE loyalty_transactions ADD COLUMN IF NOT EXISTS sale_id uuid REFERENCES sales(id) ON DELETE SET NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS loyalty_transactions_sale_idx ON loyalty_transactions (sale_id) WHERE sale_id IS NOT NULL;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS sale_loyalty_cards (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  sale_id uuid NOT NULL REFERENCES sales(id) ON DELETE CASCADE,
  card_id uuid NOT NULL REFERENCES loyalty_cards(id) ON DELETE CASCADE,
  scanned_at timestamp NOT NULL,
  scanned_via text NOT NULL,
  status text NOT NULL,
  earn_tx_id uuid REFERENCES loyalty_transactions(id) ON DELETE SET NULL,
  attached_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamp NOT NULL DEFAULT now(),
  CONSTRAINT sale_loyalty_cards_sale_card_unique UNIQUE (sale_id, card_id)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS sale_loyalty_cards_card_idx ON sale_loyalty_cards (card_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS sale_loyalty_cards_tenant_created_idx ON sale_loyalty_cards (tenant_id, created_at);
