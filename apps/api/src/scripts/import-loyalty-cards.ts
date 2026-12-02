#!/usr/bin/env tsx
/**
 * Import loyalty cards from another system's CSV export. Rules in lib/loyalty/import-cards.ts.
 *
 * Run inside an API pod (uses the pod's DATABASE_URL). Copy the CSV in, run, delete it:
 *   cd /app/apps/api && FILE=/tmp/clientes.csv TENANT=xalli PROGRAM="Xalli bebida" SOURCE=WonCards \
 *     npx tsx src/scripts/import-loyalty-cards.ts                     # preview (default)
 *   ... DRY_RUN=false npx tsx src/scripts/import-loyalty-cards.ts     # import
 * Idempotent: a second run skips the emails imported by the first one.
 * Prints no personal data (line numbers and counts only).
 */
import fs from 'node:fs'
import crypto from 'node:crypto'
import { db, loyaltyCards, loyaltyTransactions } from '@storehub/db'
import { parseImportRows, planImport, PLACEHOLDER_BIRTH_YEAR } from '../lib/loyalty/import-cards.js'
import { generateMemberCode } from '../lib/loyalty/card-visuals.js'

const env = (k: string) => process.env[k]?.trim() ?? ''
const dryRun = env('DRY_RUN') !== 'false'
const [file, tenantSlug, programRef, source] = [env('FILE'), env('TENANT'), env('PROGRAM'), env('SOURCE') || 'otro sistema']
if (!file || !tenantSlug || !programRef) {
  console.error('Faltan FILE, TENANT o PROGRAM'); process.exit(1)
}

const tenant = await db.query.tenants.findFirst({ where: (t, { eq }) => eq(t.slug, tenantSlug), columns: { id: true, name: true } })
if (!tenant) { console.error(`No existe la tienda "${tenantSlug}"`); process.exit(1) }
const programs = await db.query.loyaltyPrograms.findMany({ where: (p, { eq }) => eq(p.tenantId, tenant.id) })
const program = programs.find((p) => p.id === programRef || p.name === programRef)
if (!program) { console.error(`No existe el programa "${programRef}" en ${tenantSlug} (hay: ${programs.map((p) => p.name).join(', ')})`); process.exit(1) }

const { rows, problems } = parseImportRows(fs.readFileSync(file, 'utf8'), { rewardThreshold: program.rewardThreshold })
console.log(`${dryRun ? '[PRUEBA] ' : ''}tienda ${tenantSlug}, programa "${program.name}" (meta ${program.rewardThreshold ?? 'sin meta'}), origen ${source}`)
console.log(`filas válidas: ${rows.length} | con problemas: ${problems.length}`)
for (const p of problems) console.log(`  fila ${p.line}: ${p.message}`)
if (problems.length > 0) { console.log('No se importa nada: corrige el archivo y vuelve a correr.'); process.exit(1) }

const existing = await db.query.loyaltyCards.findMany({
  where: (c, { eq, ne, and }) => and(eq(c.programId, program.id), ne(c.status, 'voided')),
  columns: { customerEmail: true },
})
const { create, skip } = planImport(rows, new Set(existing.map((c) => (c.customerEmail ?? '').toLowerCase()).filter(Boolean)))
const dist = new Map<number, number>()
for (const r of create) dist.set(r.points, (dist.get(r.points) ?? 0) + 1)
console.log(`se crean: ${create.length} | se omiten (ya tienen tarjeta, conservan su saldo): ${skip.length}${skip.length ? ` → filas ${skip.slice(0, 20).map((r) => r.line).join(', ')}${skip.length > 20 ? ` y ${skip.length - 20} más` : ''}` : ''}`)
console.log(`  cumpleaños sin año (año ${PLACEHOLDER_BIRTH_YEAR}, se pedirá al recuperar): ${create.filter((r) => r.birthYearUnknown).length} | sin cumpleaños: ${create.filter((r) => !r.birthDate).length}`)
console.log(`  puntos: ${[...dist.entries()].sort((a, b) => a[0] - b[0]).map(([p, n]) => `${p}→${n}`).join(', ')} | total ${create.reduce((s, r) => s + r.points, 0)}`)
if (dryRun || create.length === 0) process.exit(0)

// All or nothing. Member codes are unique: generate them up front, distinct among themselves
// (a collision with an existing card would make the transaction fail and nothing is imported).
const codes = new Set<string>()
while (codes.size < create.length) codes.add(generateMemberCode())
const codeList = [...codes]
const note = `Migración ${source}`
await db.transaction(async (tx) => {
  for (const [i, r] of create.entries()) {
    const [card] = await tx.insert(loyaltyCards).values({
      tenantId: tenant.id,
      programId: program.id,
      customerName: r.name,
      customerEmail: r.email,
      customerPhone: null,
      birthDate: r.birthDate,
      birthYearUnknown: r.birthYearUnknown,
      points: r.points,
      totalVisits: 0,
      serialNumber: crypto.randomUUID(),
      memberCode: codeList[i],
      authToken: crypto.randomBytes(24).toString('hex'),
    }).returning({ id: loyaltyCards.id })
    // Auditable opening balance; 'adjust' keeps it out of visit counts and notifications.
    if (r.points > 0) {
      await tx.insert(loyaltyTransactions).values({
        tenantId: tenant.id, cardId: card.id, type: 'adjust', points: r.points, balanceAfter: r.points, note,
      })
    }
  }
})
console.log(`importadas: ${create.length} tarjetas (movimiento "${note}")`)
process.exit(0)
