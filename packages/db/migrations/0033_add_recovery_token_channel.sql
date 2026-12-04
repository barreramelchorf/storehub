-- Card links can now be generated at the counter ("Entregar tarjeta", admin panel) besides the
-- recovery email. `channel` tells them apart so the email throttling (5 min / 3 per hour) only
-- counts email links; `created_by` records which staff member generated a counter link.
-- Idempotent.
ALTER TABLE loyalty_recovery_tokens ADD COLUMN IF NOT EXISTS channel text NOT NULL DEFAULT 'email';
--> statement-breakpoint
ALTER TABLE loyalty_recovery_tokens ADD COLUMN IF NOT EXISTS created_by uuid REFERENCES users(id) ON DELETE SET NULL;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'loyalty_recovery_tokens_channel_check') THEN
    ALTER TABLE loyalty_recovery_tokens ADD CONSTRAINT loyalty_recovery_tokens_channel_check CHECK (channel IN ('email', 'counter'));
  END IF;
END $$;
