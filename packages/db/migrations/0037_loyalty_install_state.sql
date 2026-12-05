-- Google Wallet install state per card, and the resume point of campaign sends (now in the worker).
-- New columns are NULL for existing rows: "never checked", which the send rule treats as "maybe installed" until the
-- worker's reconcile job asks Google (so no installed card is skipped while the backfill runs). Idempotent.
ALTER TABLE loyalty_cards ADD COLUMN IF NOT EXISTS google_link_opened_at timestamp;
--> statement-breakpoint
ALTER TABLE loyalty_cards ADD COLUMN IF NOT EXISTS google_has_users boolean;
--> statement-breakpoint
ALTER TABLE loyalty_cards ADD COLUMN IF NOT EXISTS google_checked_at timestamp;
--> statement-breakpoint
ALTER TABLE loyalty_campaigns ADD COLUMN IF NOT EXISTS cursor_card_id uuid;
--> statement-breakpoint
-- A NEW card cannot have a Google object yet (it is created when the customer opens the Google link), so new rows
-- start as "checked: not on Android". Defaults set AFTER adding the columns: existing rows keep NULL (= not checked).
ALTER TABLE loyalty_cards ALTER COLUMN google_has_users SET DEFAULT false;
--> statement-breakpoint
ALTER TABLE loyalty_cards ALTER COLUMN google_checked_at SET DEFAULT now();
