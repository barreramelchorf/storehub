import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../packages/db/migrations')
const journal = JSON.parse(fs.readFileSync(path.join(dir, 'meta/_journal.json'), 'utf8')) as { entries: Array<{ idx: number; when: number; tag: string }> }

// Drizzle runs a migration only when its `when` is greater than the last one applied: a smaller or repeated value is skipped
// silently. These checks keep the hand-written journal honest (AGENTS.md rule 4).
describe('journal de migraciones', () => {
  it('idx consecutivo desde 0, sin huecos ni repetidos', () => {
    expect(journal.entries.map((e) => e.idx)).toEqual(journal.entries.map((_, i) => i))
  })
  it('when estrictamente creciente (si no, Drizzle salta la migración)', () => {
    for (let i = 1; i < journal.entries.length; i++) expect(journal.entries[i].when, journal.entries[i].tag).toBeGreaterThan(journal.entries[i - 1].when)
  })
  it('cada entrada tiene su archivo .sql y cada .sql tiene su entrada', () => {
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).map((f) => f.replace(/\.sql$/, '')).sort()
    expect(journal.entries.map((e) => e.tag).sort()).toEqual(files)
  })
  it('el número del archivo coincide con su idx', () => {
    for (const e of journal.entries) expect(Number(e.tag.slice(0, 4)), e.tag).toBe(e.idx)
  })
  it('la migración de la landing es la 0040 (idx 40, when 1796470000000)', () => {
    expect(journal.entries[40]).toMatchObject({ idx: 40, tag: '0040_loyalty_demo_cards', when: 1796470000000 })
  })
})
