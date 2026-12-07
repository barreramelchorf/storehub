-- Card types, part 5 (.kiro/specs/loyalty-card-types.md): new kinds of scheduled loyalty notices. expiring = a balance
-- is about to expire; expiry_applied / expiry_cancelled = an expiry was applied to (or removed from) cards already issued.
-- The new list only adds values, so every existing row still passes (prod check before deploy:
-- select count(*) from loyalty_notice_log where kind not in ('birthday', 'inactive')  -> 0). Idempotent.
ALTER TABLE loyalty_notice_log DROP CONSTRAINT IF EXISTS loyalty_notice_log_kind_check;
--> statement-breakpoint
ALTER TABLE loyalty_notice_log ADD CONSTRAINT loyalty_notice_log_kind_check
  CHECK (kind IN ('birthday', 'inactive', 'expiring', 'expiry_applied', 'expiry_cancelled'));
