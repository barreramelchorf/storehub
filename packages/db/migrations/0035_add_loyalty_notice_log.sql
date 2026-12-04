-- Scheduled loyalty notices (birthday, last-visit reminder): one row per card, kind and period, so a
-- notice is sent at most once per period even with retries or a restarted worker.
-- period: birthday -> the year ('2027'); inactive -> local date of the last visit ('2027-03-15').
-- status: pending (queued), sent, skipped_not_installed (no device), failed (retries exhausted).
-- Idempotent.
CREATE TABLE IF NOT EXISTS loyalty_notice_log (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  program_id uuid NOT NULL REFERENCES loyalty_programs(id) ON DELETE CASCADE,
  card_id uuid NOT NULL REFERENCES loyalty_cards(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('birthday', 'inactive')),
  period text NOT NULL,
  status text NOT NULL CHECK (status IN ('pending', 'sent', 'skipped_not_installed', 'failed')),
  message text,
  error text,
  created_at timestamp NOT NULL DEFAULT now(),
  sent_at timestamp
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS loyalty_notice_log_card_kind_period ON loyalty_notice_log (card_id, kind, period);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS loyalty_notice_log_program_created ON loyalty_notice_log (program_id, created_at);
