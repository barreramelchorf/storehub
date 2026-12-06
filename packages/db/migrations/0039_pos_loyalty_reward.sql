-- Prize redeemed inside a POS sale (part 2, .kiro/specs/loyalty-pos.md): which product went free, how much it took
-- off the sale, and the redemption movement (to give the prize back if the sale is cancelled). Idempotent.
ALTER TABLE sale_loyalty_cards ADD COLUMN IF NOT EXISTS reward_product_id uuid REFERENCES products(id) ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE sale_loyalty_cards ADD COLUMN IF NOT EXISTS reward_amount numeric(10, 2);
--> statement-breakpoint
ALTER TABLE sale_loyalty_cards ADD COLUMN IF NOT EXISTS redeem_tx_id uuid REFERENCES loyalty_transactions(id) ON DELETE SET NULL;
