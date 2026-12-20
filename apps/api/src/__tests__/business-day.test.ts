import { describe, it, expect, afterEach, vi } from 'vitest'

vi.mock('@storehub/db', () => ({ db: {} }))
import { businessDayOfWeek } from '../lib/sale-pricing.js'

// DC-9: weekday campaigns are decided with the day in the business time zone, not the browser's or the server host's.
describe('businessDayOfWeek', () => {
  const saved = process.env.BUSINESS_TIMEZONE
  afterEach(() => { if (saved === undefined) delete process.env.BUSINESS_TIMEZONE; else process.env.BUSINESS_TIMEZONE = saved })

  it('domingo 21:30 en Ciudad de México sigue siendo domingo aunque en UTC ya sea lunes', () => {
    process.env.BUSINESS_TIMEZONE = 'America/Mexico_City'
    expect(businessDayOfWeek(new Date('2026-12-21T03:30:00Z'))).toBe(0) // Sunday 2026-12-20 21:30 in Mexico City
    expect(new Date('2026-12-21T03:30:00Z').getUTCDay()).toBe(1)
  })

  it('usa la zona configurada', () => {
    process.env.BUSINESS_TIMEZONE = 'Asia/Tokyo'
    expect(businessDayOfWeek(new Date('2026-12-20T20:00:00Z'))).toBe(1) // Monday 05:00 in Tokyo
  })
})
