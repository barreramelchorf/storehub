-- New permission `sales.discount` (SEC-024, owner decision D-3): who may type a manual discount in a sale.
-- Before this, any user with sales.create could apply any discount (a $5,000 discount on a $100 sale was accepted).
-- Granted to every role that today has `sales.override_price` (administrador and gerente), by permission and not by
-- name, so a custom role that could already change prices keeps its behavior. Cashier roles (cajero,
-- cajero_almacenista) do NOT get it: the owner assigns it to the roles he wants after deploying.
-- Additive and idempotent: only appends a value to the jsonb array of rows that lack it; no table rewrite.
UPDATE roles
SET permissions = permissions || '["sales.discount"]'::jsonb
WHERE permissions @> '["sales.override_price"]'::jsonb
  AND NOT permissions @> '["sales.discount"]'::jsonb;
