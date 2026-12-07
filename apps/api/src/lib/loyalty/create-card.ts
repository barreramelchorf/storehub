/**
 * Inserts a loyalty card with its serial number, auth token and a unique member code. Shared by the public enrollment
 * (routes/loyalty-public.ts) and the landing demo (routes/loyalty-demo.ts), so a card is created one way only.
 * The member code is unique: on the (very unlikely) collision a new one is generated.
 */
import crypto from 'node:crypto'
import { db, loyaltyCards } from '@storehub/db'
import { generateMemberCode } from './card-visuals.js'

type NewCard = Omit<typeof loyaltyCards.$inferInsert, 'serialNumber' | 'memberCode' | 'authToken'>

export async function insertCard(values: NewCard): Promise<typeof loyaltyCards.$inferSelect> {
  const serialNumber = crypto.randomUUID()
  const authToken = crypto.randomBytes(24).toString('hex')
  for (let attempt = 0; ; attempt++) {
    try {
      const [card] = await db.insert(loyaltyCards).values({ ...values, serialNumber, memberCode: generateMemberCode(), authToken }).returning()
      return card
    } catch (err) {
      if (attempt < 4 && String((err as { message?: string })?.message).includes('loyalty_cards_member_code')) continue
      throw err
    }
  }
}
