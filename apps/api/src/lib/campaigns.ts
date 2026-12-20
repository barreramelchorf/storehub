/**
 * Campaign discount calculation engine.
 * Shared between POS preview (public endpoint) and sale creation (source of truth).
 *
 * Given the cart items and the set of active campaigns (with their eligible
 * product IDs resolved), computes the total discount and a per-campaign breakdown.
 */

export interface CampaignLine {
  productId: string
  unitPrice: number
  quantity: number
}

export interface ResolvedCampaign {
  id: string
  name: string
  type: 'nxm' | 'percentage'
  config: any // { buy, pay } | { percent }
  priority: number
  // Set of product IDs this campaign applies to (already resolved from
  // direct product links + category links)
  eligibleProductIds: Set<string>
}

export interface CampaignResult {
  campaignId: string
  name: string
  type: string
  discount: number
}

/**
 * Group the eligible cart lines into runs of (unit price, units), most expensive first.
 * Never builds one entry per unit: the cost depends on the number of lines, not on the quantities, so a huge
 * quantity (a typo or an attack) cannot exhaust memory. Quantities that are not positive finite numbers count as 0.
 */
function eligibleRuns(items: CampaignLine[], eligible: Set<string>): Array<{ price: number; count: number }> {
  const runs: Array<{ price: number; count: number }> = []
  for (const item of items) {
    if (!eligible.has(item.productId)) continue
    const count = Math.floor(Number(item.quantity))
    if (!Number.isFinite(count) || count <= 0) continue
    runs.push({ price: item.unitPrice, count })
  }
  return runs.sort((a, b) => b.price - a.price) // most expensive first
}

/** Number of positions p in [0, n) whose place inside its group of `buy` is >= `pay` (the "free" places). */
function freePlacesBefore(n: number, buy: number, pay: number): number {
  return Math.floor(n / buy) * (buy - pay) + Math.max(0, (n % buy) - pay)
}

/**
 * Compute the discount for a single campaign against the cart.
 */
function computeCampaignDiscount(campaign: ResolvedCampaign, items: CampaignLine[]): number {
  const runs = eligibleRuns(items, campaign.eligibleProductIds)
  const totalUnits = runs.reduce((s, r) => s + r.count, 0)
  if (totalUnits === 0) return 0

  if (campaign.type === 'nxm') {
    const buy = Number(campaign.config?.buy)
    const pay = Number(campaign.config?.pay)
    if (!Number.isInteger(buy) || !Number.isInteger(pay) || !buy || !pay || buy <= pay) return 0

    // Units sorted by price desc, in complete groups of `buy`: the cheapest `(buy - pay)` of each group are free,
    // i.e. the units whose position inside the group is >= pay. Counted per run in closed form.
    const covered = Math.floor(totalUnits / buy) * buy // units in complete groups; the rest pays full price
    let discount = 0
    let start = 0
    for (const run of runs) {
      const end = Math.min(start + run.count, covered)
      if (end > start) discount += run.price * (freePlacesBefore(end, buy, pay) - freePlacesBefore(start, buy, pay))
      start += run.count
      if (start >= covered) break
    }
    return Math.round(discount * 100) / 100
  }

  if (campaign.type === 'percentage') {
    const percent = Number(campaign.config?.percent)
    if (!percent) return 0
    const eligibleTotal = runs.reduce((s, r) => s + r.price * r.count, 0)
    return Math.round(eligibleTotal * (percent / 100) * 100) / 100
  }

  return 0
}

/**
 * Compute all applicable campaigns for the cart on a given day.
 * Each cart unit can only benefit from ONE campaign — campaigns are applied
 * in priority order (highest first), and units already discounted by a
 * higher-priority campaign are not reused.
 *
 * @param dayOfWeek 0-6 (0=Sunday). Campaigns with empty daysOfWeek apply always.
 */
export function calculateCampaigns(
  items: CampaignLine[],
  campaigns: ResolvedCampaign[],
  dayOfWeek: number,
  campaignDays: Record<string, number[]>,
): { totalDiscount: number; results: CampaignResult[] } {
  // Sort by priority desc so higher priority campaigns claim units first
  const sorted = [...campaigns].sort((a, b) => b.priority - a.priority)

  // Track remaining units per product (mutable copy)
  const remaining = new Map<string, number>()
  for (const item of items) {
    remaining.set(item.productId, (remaining.get(item.productId) ?? 0) + item.quantity)
  }

  const results: CampaignResult[] = []
  let totalDiscount = 0

  for (const campaign of sorted) {
    // Day-of-week filter
    const days = campaignDays[campaign.id] ?? []
    if (days.length > 0 && !days.includes(dayOfWeek)) continue

    // Build the sub-cart of still-available eligible units
    const subItems: CampaignLine[] = []
    for (const item of items) {
      if (!campaign.eligibleProductIds.has(item.productId)) continue
      const avail = remaining.get(item.productId) ?? 0
      if (avail <= 0) continue
      subItems.push({ productId: item.productId, unitPrice: item.unitPrice, quantity: avail })
    }
    if (subItems.length === 0) continue

    const discount = computeCampaignDiscount(campaign, subItems)
    if (discount <= 0) continue

    // Consume the units this campaign used (approximation: consume all eligible
    // units it touched so they can't be double-counted by lower-priority campaigns)
    for (const item of subItems) {
      remaining.set(item.productId, 0)
    }

    results.push({ campaignId: campaign.id, name: campaign.name, type: campaign.type, discount })
    totalDiscount += discount
  }

  return { totalDiscount: Math.round(totalDiscount * 100) / 100, results }
}
