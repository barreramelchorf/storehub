-- Cashiers can give discounts during a live sale (owner decision, 2026-12-20): an approval flow would break the
-- counter. Migration 0049 only granted `sales.discount` to roles that could already change prices; this one grants it to
-- every role that sells (has `sales.create`: cajero, cajero_almacenista and custom roles), in every store.
-- The size of a cashier's discount is limited by the store setting `tenants.config.cashierDiscountMaxPercent`
-- (absent = 100, so nothing changes until the owner lowers it). Roles that already have the permission are skipped.
-- Additive and idempotent: only appends a value to the jsonb array of the rows that lack it; no table rewrite.
UPDATE roles
SET permissions = permissions || '["sales.discount"]'::jsonb
WHERE permissions @> '["sales.create"]'::jsonb
  AND NOT permissions @> '["sales.discount"]'::jsonb;
