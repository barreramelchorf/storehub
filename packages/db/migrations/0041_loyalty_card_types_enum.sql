-- Card types (.kiro/specs/loyalty-card-types.md), step 1 of 2: the new movement types. Kept in its own file because a
-- value added by ALTER TYPE cannot be used until the transaction that added it commits (nothing here uses them).
-- Existing values (earn, redeem, adjust) are untouched. Idempotent.
ALTER TYPE loyalty_tx_type ADD VALUE IF NOT EXISTS 'topup';
--> statement-breakpoint
ALTER TYPE loyalty_tx_type ADD VALUE IF NOT EXISTS 'spend';
--> statement-breakpoint
ALTER TYPE loyalty_tx_type ADD VALUE IF NOT EXISTS 'cashback';
--> statement-breakpoint
ALTER TYPE loyalty_tx_type ADD VALUE IF NOT EXISTS 'coupon_use';
--> statement-breakpoint
ALTER TYPE loyalty_tx_type ADD VALUE IF NOT EXISTS 'discount_use';
--> statement-breakpoint
ALTER TYPE loyalty_tx_type ADD VALUE IF NOT EXISTS 'reversal';
--> statement-breakpoint
ALTER TYPE loyalty_tx_type ADD VALUE IF NOT EXISTS 'expire';
