// Campaign discount preview — mirrors apps/api/src/lib/campaigns.ts.
// The backend recomputes authoritatively at sale time; this is only for
// display and to set the charge amount. Keep both implementations in sync:
// apps/web/src/lib/__tests__/pos-campaigns.test.ts proves they agree.
export interface PosCampaign { id: string; name: string; type: 'nxm' | 'percentage'; config: any; priority: number; daysOfWeek: number[]; eligibleProductIds: string[] }
export interface PosCartLine { productId: string; price: number; quantity: number }

/**
 * `/api/public/campaigns?withDay=1` answers `{ dayOfWeek, campaigns }`: the weekday as the SERVER sees it (store time
 * zone), so the preview and the server decide weekday campaigns with the same day, whatever zone the browser is in.
 * An older server answers a plain array: then `dayOfWeek` is undefined and the browser's own day is used (as before).
 */
export function readCampaignsResponse(data: unknown): { campaigns: PosCampaign[]; dayOfWeek?: number } {
  if (Array.isArray(data)) return { campaigns: data as PosCampaign[] }
  const d = data as { campaigns?: unknown; dayOfWeek?: unknown } | null
  const day = typeof d?.dayOfWeek === 'number' && Number.isInteger(d.dayOfWeek) && d.dayOfWeek >= 0 && d.dayOfWeek <= 6 ? d.dayOfWeek : undefined
  return { campaigns: Array.isArray(d?.campaigns) ? (d!.campaigns as PosCampaign[]) : [], dayOfWeek: day }
}

export function calculateCampaignDiscount(
  cart: PosCartLine[],
  campaigns: PosCampaign[],
  dayOfWeek: number = new Date().getDay(),
): { totalDiscount: number; applied: Array<{ name: string; discount: number }> } {
  if (!campaigns || campaigns.length === 0 || cart.length === 0) return { totalDiscount: 0, applied: [] }
  const sorted = [...campaigns].sort((a, b) => b.priority - a.priority)
  const remaining = new Map<string, number>()
  for (const i of cart) remaining.set(i.productId, (remaining.get(i.productId) ?? 0) + i.quantity)

  const applied: Array<{ name: string; discount: number }> = []
  let totalDiscount = 0

  for (const c of sorted) {
    if (c.daysOfWeek?.length > 0 && !c.daysOfWeek.includes(dayOfWeek)) continue
    const eligible = new Set(c.eligibleProductIds)
    // Build eligible unit prices (desc) from remaining units
    const units: number[] = []
    const touched: string[] = []
    for (const i of cart) {
      if (!eligible.has(i.productId)) continue
      const avail = remaining.get(i.productId) ?? 0
      if (avail <= 0) continue
      for (let k = 0; k < avail; k++) units.push(i.price)
      touched.push(i.productId)
    }
    if (units.length === 0) continue
    units.sort((a, b) => b - a)

    let discount = 0
    if (c.type === 'nxm') {
      const buy = Number(c.config?.buy), pay = Number(c.config?.pay)
      if (buy && pay && buy > pay) {
        const freePerGroup = buy - pay
        const groups = Math.floor(units.length / buy)
        for (let g = 0; g < groups; g++) {
          const groupEnd = g * buy + buy
          for (let k = 0; k < freePerGroup; k++) discount += units[groupEnd - 1 - k]
        }
      }
    } else if (c.type === 'percentage') {
      const percent = Number(c.config?.percent)
      if (percent) discount = units.reduce((s, u) => s + u, 0) * (percent / 100)
    }
    discount = Math.round(discount * 100) / 100
    if (discount <= 0) continue

    for (const pid of touched) remaining.set(pid, 0)
    applied.push({ name: c.name, discount })
    totalDiscount += discount
  }

  return { totalDiscount: Math.round(totalDiscount * 100) / 100, applied }
}
