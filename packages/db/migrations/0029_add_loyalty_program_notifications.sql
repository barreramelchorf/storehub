-- Per-program notification settings (admin "Notificaciones"): which notices the cards send
-- (each visit, reward reached, birthday, inactivity) and their text. Empty = defaults.
-- Idempotent.
ALTER TABLE loyalty_programs ADD COLUMN IF NOT EXISTS notifications jsonb NOT NULL DEFAULT '{}'::jsonb;
