-- Scheduled campaigns (.kiro/specs/loyalty-scheduled-campaigns.md). Additive: new enum values and nullable columns, so
-- a pod from before this migration keeps working (it never creates or sends a 'scheduled' campaign; its list just shows
-- the unknown status as text). The 3 production campaigns stay 'sent' and untouched.
-- Note: the new enum values are NOT used in this file (a value added in a transaction cannot be used until it commits),
-- so the index below is a plain one.
ALTER TYPE loyalty_campaign_status ADD VALUE IF NOT EXISTS 'scheduled';
--> statement-breakpoint
ALTER TYPE loyalty_campaign_status ADD VALUE IF NOT EXISTS 'cancelled';
--> statement-breakpoint
ALTER TABLE loyalty_campaigns ADD COLUMN IF NOT EXISTS scheduled_at timestamp;
--> statement-breakpoint
ALTER TABLE loyalty_campaigns ADD COLUMN IF NOT EXISTS claimed_at timestamp;
--> statement-breakpoint
ALTER TABLE loyalty_campaigns ADD COLUMN IF NOT EXISTS cancelled_at timestamp;
--> statement-breakpoint
ALTER TABLE loyalty_campaigns ADD COLUMN IF NOT EXISTS cancelled_by uuid REFERENCES users(id);
--> statement-breakpoint
ALTER TABLE loyalty_campaigns ADD COLUMN IF NOT EXISTS cancel_reason text;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS loyalty_campaigns_due_idx ON loyalty_campaigns (status, scheduled_at);
