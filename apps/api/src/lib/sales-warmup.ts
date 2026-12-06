/**
 * Sales warm-up, run before the API accepts traffic (same idea as lib/loyalty/warmup.ts for passes).
 *
 * The first sale a fresh pod handled took ~1.5 s on staging (2026-12-05) and the next ones 30-120 ms: the first run
 * of the pricing, campaign, sale and loyalty queries (query building, JIT, connection setup). Every new pod pays it
 * (deploys, restarts, autoscaler replicas), and it used to be a cashier waiting at checkout.
 *
 * What runs here touches nothing: pricing and campaigns are reads, and the sale insert goes inside a transaction
 * that is always rolled back (no sale, no stock change, no stamp). Never throws; capped at 10 s.
 */
import { db, sales, saleItems, saleLoyaltyCards } from '@storehub/db'
import { priceSaleItems, applyActiveCampaigns } from './sale-pricing.js'
import { dailyLimitReached } from './loyalty/stamp.js'
import { verifyScanReceipt } from './loyalty/pos-logic.js'

const TIMEOUT_MS = 10_000
const ZERO = '00000000-0000-0000-0000-000000000000'
class Rollback extends Error {}
type Log = { info: (o: object, m: string) => void; warn: (o: object, m: string) => void }

async function run(log: Log) {
  const started = performance.now()
  const product = await db.query.products.findFirst({ columns: { id: true, tenantId: true, price: true } })
  if (!product) return
  const user = await db.query.users.findFirst({ where: (u, { eq }) => eq(u.tenantId, product.tenantId), columns: { id: true } })
  const priced = await priceSaleItems({
    tenantId: product.tenantId, items: [{ productId: product.id, quantity: 1, unitPrice: Number(product.price) }],
    canOverridePrice: false, honorOverrides: false, lenient: true,
  })
  if (priced.ok) await applyActiveCampaigns({ tenantId: product.tenantId, items: priced.items })
  await db.query.sales.findFirst({ where: (s, { eq, and }) => and(eq(s.tenantId, product.tenantId), eq(s.clientRequestId, ZERO)) })
  await dailyLimitReached(db, ZERO, 1)
  verifyScanReceipt('warmup.warmup', product.tenantId)
  if (user && priced.ok) {
    await db.transaction(async (tx) => {
      const [sale] = await tx.insert(sales).values({
        tenantId: product.tenantId, userId: user.id, total: '0', paymentMethod: 'cash', notes: 'warm-up (rolled back)',
      }).returning()
      await tx.insert(saleItems).values({ saleId: sale.id, productId: product.id, quantity: 1, unitPrice: '0', originalPrice: '0', subtotal: '0' })
      await tx.insert(saleLoyaltyCards).values({ tenantId: product.tenantId, saleId: sale.id, cardId: ZERO, scannedAt: new Date(), scannedVia: 'qr', status: 'pending' })
        .onConflictDoNothing().catch(() => {}) // the card does not exist (FK): only the query path matters
      throw new Rollback()
    }).catch((err) => { if (!(err instanceof Rollback)) throw err })
  }
  log.info({ ms: Math.round(performance.now() - started) }, 'ventas: warm-up listo')
}

export async function warmUpSales(log: Log): Promise<void> {
  if (process.env.SALES_WARMUP === 'off') return
  let timer: NodeJS.Timeout | undefined
  try {
    await Promise.race([
      run(log),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`timeout de ${TIMEOUT_MS} ms`)), TIMEOUT_MS) }),
    ])
  } catch (err) {
    log.warn({ err: err instanceof Error ? err.message : String(err) }, 'ventas: warm-up falló (la primera venta será más lenta)')
  } finally {
    if (timer) clearTimeout(timer)
  }
}
