-- "Notificaciones" panel: which audit rows the store's admins have already seen (one row per audit row, shared by the whole
-- store: when one admin deals with an alert, the others should not see it as new). Additive: a new empty table, no rewrite
-- of audit_log. Deleting an audit row or a store removes its marks.
CREATE TABLE IF NOT EXISTS notification_seen (
  audit_id uuid PRIMARY KEY REFERENCES audit_log(id) ON DELETE CASCADE,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  seen_by uuid REFERENCES users(id) ON DELETE SET NULL,
  seen_at timestamp NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS notification_seen_tenant_idx ON notification_seen (tenant_id);
--> statement-breakpoint
-- The panel lists audit rows of a few event types, newest first, per store.
CREATE INDEX IF NOT EXISTS audit_log_tenant_event_created_idx ON audit_log (tenant_id, event_type, created_at DESC);
