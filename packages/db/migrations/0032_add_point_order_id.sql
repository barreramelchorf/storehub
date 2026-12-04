-- SEC-005: dedicated column for the Mercado Pago Point order id, so a Point
-- order can only be registered once (partial unique index) without parsing notes.
ALTER TABLE "sales" ADD COLUMN IF NOT EXISTS "point_order_id" text;

-- Backfill from the legacy convention notes = 'point:<orderId>'.
UPDATE "sales" SET "point_order_id" = substring("notes" from '^point:(.+)$')
WHERE "point_order_id" IS NULL AND "notes" ~ '^point:.+$';

-- Partial unique index: only Point sales carry a value; other rows stay NULL.
-- If production still has duplicate Point orders this fails loudly at deploy
-- time instead of silently allowing double registration — check first.
CREATE UNIQUE INDEX IF NOT EXISTS "sales_point_order_id_unique" ON "sales" ("point_order_id") WHERE "point_order_id" IS NOT NULL;
