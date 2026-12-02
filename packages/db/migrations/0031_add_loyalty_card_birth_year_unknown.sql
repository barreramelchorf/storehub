-- Cards imported from other loyalty systems may know only the month/day of the birthday.
-- birth_date then holds a placeholder year and this flag says so (the recovery page asks the
-- customer to complete it). Idempotent.
ALTER TABLE loyalty_cards ADD COLUMN IF NOT EXISTS birth_year_unknown boolean NOT NULL DEFAULT false;
