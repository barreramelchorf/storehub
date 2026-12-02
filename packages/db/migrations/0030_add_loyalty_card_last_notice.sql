-- Last visit notice of a loyalty card (text of the "Al comprar" / "Al alcanzar la recompensa"
-- notification). The Apple pass shows it in a field with changeMessage '%@': iOS only shows a
-- custom notification text through %@ (a literal changeMessage shows the generic
-- "the card changed"). Saved at scan time so re-issues keep the same value. Idempotent.
ALTER TABLE loyalty_cards ADD COLUMN IF NOT EXISTS last_notice text;
