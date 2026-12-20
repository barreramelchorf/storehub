-- Usernames are unique per store without distinguishing case: the login looks a user up by (store, username), so two
-- equal usernames in one store made it ambiguous. Partial index: accounts without username (NULL) are not affected.
-- Idempotent. Before adding the constraint it checks the data: if there are repeated usernames it STOPS with a message
-- that lists them (the whole migration is rolled back), instead of failing in the middle of the index build.
-- Production check beforehand (read only): see .kiro/specs/loyalty-only-store.md, section "Usuarios únicos".
DO $$
DECLARE
  dup text;
BEGIN
  SELECT string_agg(format('tienda %s usuario "%s" x%s', tenant_id, lname, n), '; ')
    INTO dup
    FROM (
      SELECT tenant_id, lower(username) AS lname, count(*) AS n
        FROM users
       WHERE username IS NOT NULL
       GROUP BY tenant_id, lower(username)
      HAVING count(*) > 1
       LIMIT 20
    ) d;
  IF dup IS NOT NULL THEN
    RAISE EXCEPTION 'users_tenant_username_lower_unique: hay usuarios repetidos (sin distinguir mayúsculas); corrígelos antes de migrar: %', dup;
  END IF;
END $$;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS users_tenant_username_lower_unique ON users (tenant_id, lower(username)) WHERE username IS NOT NULL;
