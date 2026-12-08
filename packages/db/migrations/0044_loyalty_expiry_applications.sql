-- Card types, part 5 (.kiro/specs/loyalty-card-types.md, review 2026-12-07): every "vencer el saldo de tarjetas ya
-- entregadas" is recorded with the cards it changed and the expiry each one had before, so cancelling it restores exactly
-- those cards (and not cards whose date comes from the program's rule). New tables only: no existing data is touched.
-- Idempotent.
CREATE TABLE IF NOT EXISTS loyalty_expiry_applications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  program_id uuid NOT NULL REFERENCES loyalty_programs(id) ON DELETE CASCADE,
  expiry_date date NOT NULL,
  expires_at timestamp NOT NULL,
  under_responsibility boolean NOT NULL DEFAULT false,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamp NOT NULL DEFAULT now(),
  cancelled_at timestamp,
  cancelled_by uuid REFERENCES users(id) ON DELETE SET NULL
);
--> statement-breakpoint
-- One live application per program and date (a double click or retry finds it instead of creating a second one).
CREATE UNIQUE INDEX IF NOT EXISTS loyalty_expiry_applications_live ON loyalty_expiry_applications (program_id, expiry_date) WHERE cancelled_at IS NULL;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS loyalty_expiry_application_cards (
  application_id uuid NOT NULL REFERENCES loyalty_expiry_applications(id) ON DELETE CASCADE,
  card_id uuid NOT NULL REFERENCES loyalty_cards(id) ON DELETE CASCADE,
  previous_expires_at timestamp,
  -- The live application that had set previous_expires_at, if any: cancelling this one restores that date only while
  -- that application is still live (else it goes further back).
  previous_application_id uuid REFERENCES loyalty_expiry_applications(id) ON DELETE SET NULL,
  PRIMARY KEY (application_id, card_id)
);
--> statement-breakpoint
-- Tables created by an earlier draft of this migration (local databases only; never deployed).
ALTER TABLE loyalty_expiry_application_cards ADD COLUMN IF NOT EXISTS previous_application_id uuid REFERENCES loyalty_expiry_applications(id) ON DELETE SET NULL;
--> statement-breakpoint
-- Cancel, list and card deletion look rows up by card; the store's applications by tenant.
CREATE INDEX IF NOT EXISTS loyalty_expiry_application_cards_card_idx ON loyalty_expiry_application_cards (card_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS loyalty_expiry_applications_tenant_idx ON loyalty_expiry_applications (tenant_id);
