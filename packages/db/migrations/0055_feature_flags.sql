-- Internal development flags per store (batch "ajustes", decision of 2026-12-20). They are switched by the developers with
-- scripts/feature-flag.mjs, NOT by the platform or the store: that is why they live here and not in tenants.config (which
-- Configuración and the platform edit and which the public info exposes). First flag: point_server_order (the server decides
-- the Point charge amount, migration 0054). A missing row means OFF. Additive: a new empty table, nothing existing changes.
CREATE TABLE IF NOT EXISTS feature_flags (
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  flag text NOT NULL,
  enabled boolean NOT NULL DEFAULT false,
  updated_at timestamp NOT NULL DEFAULT now(),
  updated_by text,
  note text,
  PRIMARY KEY (tenant_id, flag)
);
