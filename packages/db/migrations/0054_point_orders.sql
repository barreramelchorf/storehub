-- Server-side Point orders (batch L21, decision D-5). With the internal flag `point_server_order` ON (table feature_flags, migration 0055), the POS no
-- longer tells the server how much to charge: it sends the cart, the server prices it, FREEZES the result in one row of
-- this table and charges the terminal exactly `total`. register-sale then receives only the Mercado Pago order id and
-- registers the sale from the frozen row, so a price change, a closed browser or a tampered request cannot change what
-- was agreed at the moment of the charge. The row is also what the worker reconciles when the browser never came back.
-- Additive: a new empty table, no change to existing data or to the sales path of stores with the switch OFF.
--   status: creating (saved, Mercado Pago not called yet) | sent (on the terminal) | registered (sale saved)
--           | canceled | expired | failed (Mercado Pago refused to create it, or it was never confirmed)
CREATE TABLE IF NOT EXISTS point_orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id),
  sale_user_id uuid NOT NULL REFERENCES users(id),
  client_request_id uuid,
  mp_order_id text,
  status text NOT NULL DEFAULT 'creating',
  items jsonb NOT NULL,
  cards jsonb NOT NULL DEFAULT '[]',
  items_total numeric(10,2) NOT NULL,
  campaign_discount numeric(10,2) NOT NULL DEFAULT 0,
  reward_discount numeric(10,2) NOT NULL DEFAULT 0,
  manual_discount numeric(10,2) NOT NULL DEFAULT 0,
  tip numeric(10,2) NOT NULL DEFAULT 0,
  total numeric(10,2) NOT NULL,
  audit jsonb NOT NULL DEFAULT '{}',
  paid_amount numeric(10,2),
  sale_id uuid REFERENCES sales(id) ON DELETE SET NULL,
  registered_via text,
  created_at timestamp NOT NULL DEFAULT now(),
  updated_at timestamp NOT NULL DEFAULT now()
);
--> statement-breakpoint
-- One row per Mercado Pago order (the id the terminal, the poll and register-sale use).
CREATE UNIQUE INDEX IF NOT EXISTS point_orders_mp_order_unique ON point_orders (tenant_id, mp_order_id) WHERE mp_order_id IS NOT NULL;
--> statement-breakpoint
-- A retry or double tap of the same charge (same checkout key) finds the live order instead of charging twice.
CREATE UNIQUE INDEX IF NOT EXISTS point_orders_client_request_unique ON point_orders (tenant_id, client_request_id)
  WHERE client_request_id IS NOT NULL AND status IN ('creating', 'sent', 'registered');
--> statement-breakpoint
-- The worker's scan: orders still waiting on a payment, oldest first.
CREATE INDEX IF NOT EXISTS point_orders_open_idx ON point_orders (created_at) WHERE status IN ('creating', 'sent');
