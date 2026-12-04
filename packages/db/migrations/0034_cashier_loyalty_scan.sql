-- Cashiers scan loyalty cards at the counter (add a visit, look a customer up by phone). The default
-- roles 'cajero' and 'cajero_almacenista' were created without 'loyalty.scan'. Adds it to the
-- existing rows of every tenant; only adds, never removes. Idempotent.
UPDATE roles
SET permissions = permissions || '["loyalty.scan"]'::jsonb
WHERE name IN ('cajero', 'cajero_almacenista')
  AND NOT (permissions ? 'loyalty.scan');
