/**
 * Import loyalty cards from another loyalty system (CSV export). Pure part: parse, validate and
 * plan; scripts/import-loyalty-cards.ts applies the plan to the database.
 *
 * Expected columns (header names are matched loosely, accents/case ignored):
 *   nombre | correo | cumpleaños (AAAA-MM-DD, or MM-DD when the year is unknown) | puntos
 *   [premios] [nota]
 * Rules:
 *  - The email identifies the customer. A row whose email already has a card in the program
 *    (not voided) is skipped: that card keeps its balance.
 *  - Birthday without year (MM-DD, or year 1900, a placeholder some systems use) is stored with
 *    PLACEHOLDER_YEAR and birthYearUnknown = true; the recovery page asks for the full date.
 *  - Imported balance = puntos + premios × reward threshold (prizes waiting are kept as points:
 *    the pass shows them as PREMIOS).
 *  - Any invalid row stops the whole import (nothing half-done); fix the file and run again.
 */
export interface ImportRow {
  line: number
  name: string
  email: string
  birthDate: string | null
  birthYearUnknown: boolean
  points: number
}
export interface ImportProblem { line: number; message: string }

/** Year used for birthdays without year: 2000 is a leap year, so 02-29 stays valid. */
export const PLACEHOLDER_BIRTH_YEAR = 2000

/** Minimal RFC 4180 CSV reader: quotes, escaped quotes, commas/newlines inside quotes, BOM. */
export function parseCsv(text: string): string[][] {
  const src = text.replace(/^\uFEFF/, '')
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let quoted = false
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]
    if (quoted) {
      if (ch === '"' && src[i + 1] === '"') { field += '"'; i++ }
      else if (ch === '"') quoted = false
      else field += ch
    } else if (ch === '"') quoted = true
    else if (ch === ',') { row.push(field); field = '' }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i++
      row.push(field); rows.push(row); row = []; field = ''
    } else field += ch
  }
  if (field !== '' || row.length > 0) { row.push(field); rows.push(row) }
  return rows.filter((r) => r.some((c) => c.trim() !== ''))
}

const fold = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim()
const COLUMN_HINTS: Record<'name' | 'email' | 'birthday' | 'points' | 'prizes', RegExp> = {
  name: /^(nombre|name)/,
  email: /^(correo|email|e-mail)/,
  birthday: /^(cumple|nacimiento|fecha de nacimiento|birth)/,
  points: /^(puntos|sellos|points|stamps)/,
  prizes: /^(premios|recompensas|prizes|rewards)/,
}

function isRealDate(y: number, m: number, d: number): boolean {
  const t = new Date(Date.UTC(y, m - 1, d))
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d
}

/** One birthday cell → stored date + whether the year is unknown; null = invalid. */
export function parseBirthday(raw: string, placeholderYear = PLACEHOLDER_BIRTH_YEAR, today = new Date()):
  { birthDate: string | null; birthYearUnknown: boolean } | null {
  const v = raw.trim()
  if (v === '') return { birthDate: null, birthYearUnknown: false }
  const pad = (n: number) => String(n).padStart(2, '0')
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(v)
  if (m) {
    const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])]
    if (y <= 1900) return isRealDate(placeholderYear, mo, d) ? { birthDate: `${placeholderYear}-${pad(mo)}-${pad(d)}`, birthYearUnknown: true } : null
    if (!isRealDate(y, mo, d) || new Date(Date.UTC(y, mo - 1, d)) > today) return null
    return { birthDate: `${y}-${pad(mo)}-${pad(d)}`, birthYearUnknown: false }
  }
  m = /^(\d{1,2})-(\d{1,2})$/.exec(v)
  if (m) {
    const [mo, d] = [Number(m[1]), Number(m[2])]
    return isRealDate(placeholderYear, mo, d) ? { birthDate: `${placeholderYear}-${pad(mo)}-${pad(d)}`, birthYearUnknown: true } : null
  }
  return null
}

const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/

export function parseImportRows(text: string, opts: { rewardThreshold: number | null; placeholderYear?: number; today?: Date }):
  { rows: ImportRow[]; problems: ImportProblem[] } {
  const table = parseCsv(text)
  const problems: ImportProblem[] = []
  if (table.length === 0) return { rows: [], problems: [{ line: 1, message: 'El archivo está vacío' }] }
  const header = table[0].map(fold)
  const col = (k: keyof typeof COLUMN_HINTS) => header.findIndex((h) => COLUMN_HINTS[k].test(h))
  const idx = { name: col('name'), email: col('email'), birthday: col('birthday'), points: col('points'), prizes: col('prizes') }
  for (const k of ['name', 'email', 'points'] as const) {
    if (idx[k] < 0) problems.push({ line: 1, message: `Falta la columna "${k === 'name' ? 'nombre' : k === 'email' ? 'correo' : 'puntos'}"` })
  }
  if (problems.length > 0) return { rows: [], problems }

  const rows: ImportRow[] = []
  const seen = new Map<string, number>()
  table.slice(1).forEach((cells, i) => {
    const line = i + 2
    const cell = (j: number) => (j >= 0 ? (cells[j] ?? '').trim() : '')
    const name = cell(idx.name).replace(/\s+/g, ' ')
    const email = cell(idx.email).toLowerCase()
    const bad = (message: string) => problems.push({ line, message })
    if (!name) return bad('Falta el nombre')
    if (!EMAIL_RE.test(email)) return bad('Correo inválido')
    if (seen.has(email)) return bad(`Correo repetido (también en la fila ${seen.get(email)})`)
    seen.set(email, line)
    const birthday = parseBirthday(cell(idx.birthday), opts.placeholderYear, opts.today)
    if (!birthday) return bad('Cumpleaños inválido (usa AAAA-MM-DD o MM-DD)')
    const pointsRaw = cell(idx.points)
    const prizesRaw = cell(idx.prizes) || '0'
    if (!/^\d+$/.test(pointsRaw)) return bad('Puntos inválidos (entero de 0 en adelante)')
    if (!/^\d+$/.test(prizesRaw)) return bad('Premios inválidos (entero de 0 en adelante)')
    const prizes = Number(prizesRaw)
    if (prizes > 0 && !opts.rewardThreshold) return bad('Trae premios pero el programa no tiene meta')
    rows.push({ line, name, email, ...birthday, points: Number(pointsRaw) + prizes * (opts.rewardThreshold ?? 0) })
  })
  return { rows, problems }
}

/** Which rows to create; rows whose email already has a card in the program are skipped. */
export function planImport(rows: ImportRow[], existingEmails: Set<string>) {
  const create: ImportRow[] = []
  const skip: ImportRow[] = []
  for (const r of rows) (existingEmails.has(r.email) ? skip : create).push(r)
  return { create, skip }
}
