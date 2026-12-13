-- Cash sessions, phase 2A (.kiro/specs/cash-sessions.md): cash that enters or leaves the drawer outside a sale
-- (supplies, staff pay, services, withdrawals, extra float). They count toward the expected cash at close.
-- New table only: no existing row or constraint is touched, so no production check is needed. Idempotent.
CREATE TABLE IF NOT EXISTS cash_movements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  cash_session_id uuid NOT NULL REFERENCES cash_sessions(id),
  direction text NOT NULL CHECK (direction IN ('in', 'out')),
  category text NOT NULL,
  amount_cents integer NOT NULL CHECK (amount_cents > 0 AND amount_cents <= 10000000),
  reason text NOT NULL CHECK (char_length(btrim(reason)) >= 3),
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamp NOT NULL DEFAULT now(),
  client_request_id uuid,
  voided_at timestamp,
  voided_by uuid REFERENCES users(id),
  void_reason text,
  CONSTRAINT cash_movements_void_all_or_none CHECK (
    (voided_at IS NULL AND voided_by IS NULL AND void_reason IS NULL)
    OR (voided_at IS NOT NULL AND voided_by IS NOT NULL AND void_reason IS NOT NULL)
  )
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS cash_movements_client_request_unique ON cash_movements (tenant_id, client_request_id) WHERE client_request_id IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS cash_movements_session_idx ON cash_movements (tenant_id, cash_session_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS cash_movements_created_idx ON cash_movements (tenant_id, created_at);
