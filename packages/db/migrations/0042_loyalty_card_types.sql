-- Card types (.kiro/specs/loyalty-card-types.md), step 2 of 2. Every existing program stays a stamps program (the
-- column default) and every existing card/movement keeps its data: only new nullable or defaulted columns are added.
-- Safe because new columns have no earlier rows to violate the CHECKs (prod check before deploy:
-- select count(*) from loyalty_programs where card_type <> 'stamps'  -> 0). Idempotent.
ALTER TABLE loyalty_programs ADD COLUMN IF NOT EXISTS card_type text NOT NULL DEFAULT 'stamps'
  CHECK (card_type IN ('stamps', 'coupon', 'cashback', 'gift', 'discount'));
--> statement-breakpoint
ALTER TABLE loyalty_programs ADD COLUMN IF NOT EXISTS type_config jsonb NOT NULL DEFAULT '{}'::jsonb;
--> statement-breakpoint
-- Money balance in cents (gift, cashback). Never negative, enforced here as the last line of defence.
ALTER TABLE loyalty_cards ADD COLUMN IF NOT EXISTS balance_cents integer NOT NULL DEFAULT 0 CHECK (balance_cents >= 0);
--> statement-breakpoint
-- Uses left of a coupon (not `points`: a stray stamp must never give a coupon use).
ALTER TABLE loyalty_cards ADD COLUMN IF NOT EXISTS uses_left integer CHECK (uses_left IS NULL OR uses_left >= 0);
--> statement-breakpoint
-- Card expiry (coupon, discount, gift/cashback with expiry). NULL = does not expire.
ALTER TABLE loyalty_cards ADD COLUMN IF NOT EXISTS expires_at timestamp;
--> statement-breakpoint
-- Money columns of the movement ledger. Old rows keep NULL. amount_cents is signed (+ in, - out).
ALTER TABLE loyalty_transactions ADD COLUMN IF NOT EXISTS amount_cents integer;
--> statement-breakpoint
ALTER TABLE loyalty_transactions ADD COLUMN IF NOT EXISTS balance_after_cents integer;
--> statement-breakpoint
ALTER TABLE loyalty_transactions ADD COLUMN IF NOT EXISTS purchase_cents integer;
--> statement-breakpoint
ALTER TABLE loyalty_transactions ADD COLUMN IF NOT EXISTS parent_tx_id uuid REFERENCES loyalty_transactions(id) ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE loyalty_transactions ADD COLUMN IF NOT EXISTS reverses_tx_id uuid REFERENCES loyalty_transactions(id) ON DELETE SET NULL;
--> statement-breakpoint
-- A movement can be reversed once.
CREATE UNIQUE INDEX IF NOT EXISTS loyalty_transactions_reverses_unique ON loyalty_transactions (reverses_tx_id) WHERE reverses_tx_id IS NOT NULL;
