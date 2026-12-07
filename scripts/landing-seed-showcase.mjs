// Seeds a LOCAL store with invented data for the landing screenshots (.kiro/specs/landing.md, section 4.1).
// Refuses to run against anything but localhost. Names are invented, emails use @loyalty-test.invalid and
// phones are fake (55 + 8 digits starting with 0). The store is deleted with `cleanup()` (see landing-screenshots.mjs).
//
//   docker compose up -d && node scripts/landing-seed-showcase.mjs       (prints the store slug)
import { execFileSync } from 'node:child_process'

export const API = process.env.API_URL ?? 'http://localhost:3001'
export const SLUG = process.env.SHOWCASE_SLUG ?? 'landing-shots'
export const PASSWORD = 'E2e-Test-Pass1!'
const KEY = process.env.PLATFORM_API_KEY ?? 'dev-platform-key-not-a-secret'
if (!['localhost', '127.0.0.1'].includes(new URL(API).hostname)) throw new Error('Solo localhost')

export function psql(query) {
  return execFileSync('docker', ['compose', 'exec', '-T', 'postgres', 'psql', '-U', 'storehub', '-At', '-c', query], { encoding: 'utf8' }).trim()
}
async function call(method, path, { token, body, platform } = {}) {
  const res = await fetch(API + path, { method, headers: { 'content-type': 'application/json', 'x-tenant-slug': SLUG, ...(token ? { authorization: `Bearer ${token}` } : {}), ...(platform ? { 'x-platform-key': KEY } : {}) }, body: body ? JSON.stringify(body) : undefined })
  const text = await res.text(); let json; try { json = JSON.parse(text) } catch { json = text }
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${text.slice(0, 200)}`)
  return json
}

export async function cleanup() {
  const id = psql(`select id from tenants where slug = '${SLUG}'`)
  if (!id) return
  psql(`delete from sales where tenant_id = '${id}'; delete from tenants where id = '${id}'`)
}

const NAMES = ['María Fernández', 'Carlos Ramírez', 'Ana Torres', 'Luis Hernández', 'Sofía Morales', 'Diego Castillo', 'Valeria Ruiz', 'Jorge Navarro', 'Paola Medina', 'Andrés Salinas', 'Daniela Ortega', 'Ricardo Vega', 'Fernanda Luna', 'Miguel Ángel Reyes']

export async function seed() {
  await cleanup()
  const created = await call('POST', '/api/platform/tenants', { platform: true, body: { name: 'Café Demo StoreHub', slug: SLUG, adminEmail: `admin@${SLUG}.invalid`, adminPassword: PASSWORD } })
  const tenantId = created.tenant.id
  await call('PUT', `/api/platform/tenants/${tenantId}`, { platform: true, body: { loyaltyEnabled: true } })
  psql(`update users set must_change_password = false where tenant_id = '${tenantId}'`)
  const login = async (email) => (await call('POST', '/api/auth/login', { body: { email, password: PASSWORD } })).accessToken
  const admin = await login(`admin@${SLUG}.invalid`)
  const roles = await call('GET', '/api/admin/roles', { token: admin })
  await call('POST', '/api/admin/users', { token: admin, body: { email: `cajera@${SLUG}.invalid`, password: PASSWORD, roleId: roles.find((r) => r.name === 'cajero').id } })
  psql(`update users set must_change_password = false where tenant_id = '${tenantId}'`)
  const cashier = await login(`cajera@${SLUG}.invalid`)

  const bebidas = await call('POST', '/api/admin/categories', { token: admin, body: { name: 'Bebidas' } })
  const pan = await call('POST', '/api/admin/categories', { token: admin, body: { name: 'Panadería' } })
  const products = {}
  for (const [name, price, cat] of [['Café americano', 35, bebidas], ['Latte', 55, bebidas], ['Capuchino', 55, bebidas], ['Chai', 60, bebidas], ['Croissant', 45, pan], ['Pan de elote', 40, pan]]) {
    products[name] = await call('POST', '/api/admin/products', { token: admin, body: { categoryId: cat.id, name, price, stock: 80 } })
  }

  const program = await call('POST', '/api/admin/loyalty/programs', { token: admin, body: {
    name: 'Tarjeta de sellos', pointsPerVisit: 1, welcomePoints: 0, maxScansPerDay: 1, rewardThreshold: 5, rewardDescription: 'Café de cortesía',
    branding: { bgColor: '#7C4A2D', fgColor: '#FFFFFF', labelColor: '#F3E3D3' },
  } })

  const cards = []
  for (let i = 0; i < NAMES.length; i++) {
    const phone = `550${String(1000000 + i * 7919).slice(0, 7)}`
    const e = await fetch(`${API}/api/public/loyalty/enroll`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-tenant-slug': SLUG }, body: JSON.stringify({
      customerName: NAMES[i], customerEmail: `cliente${i}@loyalty-test.invalid`, customerPhone: phone, programId: program.id,
      birthDate: i % 4 === 0 ? `199${i % 10}-12-${String(10 + i).padStart(2, '0')}` : '' }) })
    const body = await e.json()
    if (e.status !== 201) throw new Error(`enroll ${e.status} ${JSON.stringify(body)}`)
    cards.push({ id: body.cardId, name: NAMES[i], phone })
  }
  // Varied progress, visits and installed cards (a registered iPhone), so the panel shows a lived-in program.
  const points = [5, 4, 3, 2, 1, 4, 2, 0, 3, 1, 5, 2, 3, 1]
  for (let i = 0; i < cards.length; i++) {
    psql(`update loyalty_cards set points = ${points[i]}, total_visits = ${points[i] + (i % 3) * 4}, last_scan_at = now() - interval '${1 + i * 2} days' where id = '${cards[i].id}'`)
    if (i % 3 !== 2) psql(`insert into apple_pass_registrations (card_id, device_library_id, push_token) values ('${cards[i].id}', 'showcase-${i}', 'showcase-token-${i}')`)
  }

  await call('POST', '/api/admin/loyalty/campaigns', { token: admin, body: { programId: program.id, message: '¡Hola {nombre}! Esta semana tu {premio} te espera: ven por tu café y aprovecha el 2x1 en capuchinos.' } })

  // Approvals: a backdated sale by the cashier (needs approval) and a delete request.
  const yesterday = new Date(Date.now() - 24 * 3600_000).toISOString()
  const item = (n, q = 1) => ({ productId: products[n].id, quantity: q, unitPrice: Number(products[n].price) })
  await call('POST', '/api/admin/sales', { token: cashier, body: { items: [item('Latte', 2), item('Croissant')], paymentMethod: 'cash', saleDate: yesterday } })
  const toDelete = await call('POST', '/api/admin/sales', { token: cashier, body: { items: [item('Café americano', 3)], paymentMethod: 'card' } })
  await call('POST', `/api/admin/sales/${toDelete.id}/request-delete`, { token: cashier, body: { reason: 'Cobro duplicado por error' } })

  // A sale where a customer paid with a prize: the card is read by its QR code (member code) and one unit of the
  // first item goes free ("premio como producto en $0"). Uses the last card of the list (5 points).
  const prizeCard = cards[10]
  const code = psql(`select member_code from loyalty_cards where id = '${prizeCard.id}'`)
  const scan = await call('POST', '/api/admin/pos/loyalty/scan', { token: cashier, body: { code } })
  await call('POST', '/api/admin/sales', { token: cashier, body: { items: [item('Capuchino', 1), item('Pan de elote', 1)], paymentMethod: 'cash', loyaltyCards: [{ token: scan.token, rewardItemIndex: 0 }] } })
  return { slug: SLUG, tenantId, program, cards, products }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const s = await seed()
  console.log(JSON.stringify({ slug: s.slug, cards: s.cards.length }))
}
