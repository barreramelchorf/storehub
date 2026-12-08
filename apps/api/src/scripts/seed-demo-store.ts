#!/usr/bin/env tsx
/**
 * Creates (or repairs) the landing demo store: "Café Demo StoreHub" with one loyalty program and an inactive system
 * user that is the author of the demo stamps (.kiro/specs/landing.md, sections 5.2 and 5.6). Idempotent: run it as many
 * times as you want, in Compose, staging or production.
 *
 *   cd /app/apps/api && npx tsx src/scripts/seed-demo-store.ts
 *   DEMO_TENANT_SLUG=otro-slug npx tsx src/scripts/seed-demo-store.ts        (default slug: demo-storehub)
 *
 * Safety: if a store with that slug exists and is NOT marked config.demo = true, the script stops without touching it,
 * so it can never turn a real store into the demo. Creates no customers and no login: the system user is inactive and
 * has an unusable password hash.
 */
import { db, tenants, roles, users, loyaltyPrograms } from '@storehub/db'
import { eq } from 'drizzle-orm'
import { demoTenantSlug } from '../lib/loyalty/demo-logic.js'

const slug = demoTenantSlug()
if (!/^[a-z0-9][a-z0-9-]{1,40}$/.test(slug)) { console.error(`DEMO_TENANT_SLUG inválido: "${slug}"`); process.exit(1) }

const NAME = 'Café Demo StoreHub'
// Look of the demo card (landing and the visitors' phones). A vivid orange: it stands out on the dark indigo landing
// (complementary color) and suits a café. White text on it: 5.2:1 contrast (WCAG AA).
const CARD_COLOR = '#C2410C'
const BRANDING = { primaryColor: CARD_COLOR, secondaryColor: '#FFEDD5' }
const PROGRAM = {
  name: 'Tarjeta de sellos',
  pointsPerVisit: 1,
  welcomePoints: 0,
  maxScansPerDay: 1,
  rewardThreshold: 5,
  rewardDescription: 'Café de cortesía',
  branding: { bgColor: CARD_COLOR, fgColor: '#FFFFFF', labelColor: '#FFEDD5' },
  notifications: {
    earn: { enabled: true, message: '¡Sello agregado, {nombre}! Llevas {progreso}.' },
    prize: { enabled: true, message: '¡Completaste tus sellos! Gana {premio}: toca "Canjear premio" en la página.' },
    redeem: { enabled: true, message: '¡Listo! Canjeaste tu {premio}. Así le llega el aviso a tus clientes.' },
  },
}

let tenant = await db.query.tenants.findFirst({ where: (t, { eq }) => eq(t.slug, slug) })
if (tenant) {
  const cfg = (tenant.config ?? {}) as { demo?: boolean; modules?: Record<string, boolean> }
  if (cfg.demo !== true) {
    console.error(`Ya existe una tienda "${slug}" que NO es la demo (config.demo no es true). No se toca nada.`)
    process.exit(1)
  }
  const modules = { ...(cfg.modules ?? {}), loyalty: true }
  // The seed owns the demo's look: every run applies it (the store cannot be edited from the panel or /platform).
  ;[tenant] = await db.update(tenants).set({ name: NAME, config: { ...cfg, modules, branding: { ...((cfg as any).branding ?? {}), ...BRANDING } } }).where(eq(tenants.id, tenant.id)).returning()
  console.log(`Tienda demo existente: ${slug}`)
} else {
  ;[tenant] = await db.insert(tenants).values({
    slug, name: NAME, giro: 'cafeteria',
    config: { demo: true, branding: BRANDING, contact: {}, social: {}, modules: { loyalty: true }, meta: { title: NAME } },
  }).returning()
  console.log(`Tienda demo creada: ${slug}`)
}

// System user: author of the demo stamps. Inactive (cannot log in) and without any permission.
let role = await db.query.roles.findFirst({ where: (r, { eq, and }) => and(eq(r.tenantId, tenant!.id), eq(r.name, 'sistema-demo')) })
if (!role) [role] = await db.insert(roles).values({ tenantId: tenant.id, name: 'sistema-demo', permissions: [], isDefault: false }).returning()
const email = `demo-system@${slug}.invalid`
const user = await db.query.users.findFirst({ where: (u, { eq, and }) => and(eq(u.tenantId, tenant!.id), eq(u.email, email)) })
if (!user) {
  // '!' is not a bcrypt hash: no password can ever match it. The account is also inactive.
  await db.insert(users).values({ tenantId: tenant.id, email, username: 'demo-system', passwordHash: '!', roleId: role!.id, active: false, mustChangePassword: false })
  console.log('Usuario de sistema creado')
}

// Program: exactly one active program. The goal and the prize come from here.
const programs = await db.query.loyaltyPrograms.findMany({ where: (p, { eq }) => eq(p.tenantId, tenant!.id) })
if (programs.length === 0) {
  await db.insert(loyaltyPrograms).values({ tenantId: tenant.id, ...PROGRAM })
  console.log(`Programa creado: ${PROGRAM.name} (${PROGRAM.rewardThreshold} sellos → ${PROGRAM.rewardDescription})`)
} else if (programs.filter((p) => p.active).length !== 1) {
  console.error('La tienda demo debe tener exactamente un programa activo. Revísalo a mano.'); process.exit(1)
} else {
  const active = programs.find((p) => p.active)!
  await db.update(loyaltyPrograms).set({ branding: { ...((active.branding as object) ?? {}), ...PROGRAM.branding } }).where(eq(loyaltyPrograms.id, active.id))
  console.log('Programa ya existe: se aplicaron los colores de la demo (lo demás no se modifica)')
}
console.log('Listo.')
process.exit(0)
