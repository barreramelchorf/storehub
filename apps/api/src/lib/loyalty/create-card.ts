/**
 * Inserts a loyalty card with its serial number, auth token and a unique member code. Shared by the public enrollment
 * (routes/loyalty-public.ts) and the landing demo (routes/loyalty-demo.ts), so a card is created one way only.
 * The member code is unique: on the (very unlikely) collision a new one is generated.
 *
 * `check` (optional) runs first in the same transaction, e.g. lock the program and count its coupons against the limit:
 * a string refuses the card (thrown as CardRefused with that message), so the check and the insert cannot be split by
 * another registration. A collision aborts the transaction, so the retry starts a new one.
 */
import crypto from 'node:crypto'
import { db, loyaltyCards } from '@storehub/db'
import { generateMemberCode } from './card-visuals.js'

type NewCard = Omit<typeof loyaltyCards.$inferInsert, 'serialNumber' | 'memberCode' | 'authToken'>
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]

export class CardRefused extends Error {}

export async function insertCard(values: NewCard, check?: (tx: Tx) => Promise<string | null>): Promise<typeof loyaltyCards.$inferSelect> {
  const serialNumber = crypto.randomUUID()
  const authToken = crypto.randomBytes(24).toString('hex')
  for (let attempt = 0; ; attempt++) {
    try {
      return await db.transaction(async (tx) => {
        const refused = check ? await check(tx) : null
        if (refused) throw new CardRefused(refused)
        const [card] = await tx.insert(loyaltyCards).values({ ...values, serialNumber, memberCode: generateMemberCode(), authToken }).returning()
        return card
      })
    } catch (err) {
      if (err instanceof CardRefused) throw err
      if (attempt < 4 && String((err as { message?: string })?.message).includes('loyalty_cards_member_code')) continue
      throw err
    }
  }
}
