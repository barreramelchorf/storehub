-- Short member code for loyalty cards: the new QR payload (8 chars of Crockford base32,
-- no I/L/O/U). Shorter than the UUID, so the QR drops from 29x29 to 21x21 modules and is
-- easier for webcams. Old passes keep working: the scanner still accepts the card UUID.
-- Idempotent: column, backfill and index are each guarded.
ALTER TABLE loyalty_cards ADD COLUMN IF NOT EXISTS member_code text;
--> statement-breakpoint
DO $$
DECLARE
  r record;
  alphabet constant text := '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  code text;
  i int;
BEGIN
  FOR r IN SELECT id FROM loyalty_cards WHERE member_code IS NULL LOOP
    LOOP
      code := '';
      FOR i IN 1..8 LOOP
        code := code || substr(alphabet, 1 + floor(random() * 32)::int, 1);
      END LOOP;
      EXIT WHEN NOT EXISTS (SELECT 1 FROM loyalty_cards WHERE member_code = code);
    END LOOP;
    UPDATE loyalty_cards SET member_code = code WHERE id = r.id;
  END LOOP;
END $$;
--> statement-breakpoint
ALTER TABLE loyalty_cards ALTER COLUMN member_code SET NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS loyalty_cards_member_code_uq ON loyalty_cards (member_code);
