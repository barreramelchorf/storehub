#!/usr/bin/env node
/**
 * Schema drift check: compares the schema that the repo's migrations produce against a live database.
 *
 * 1. Starts a throwaway Postgres (same image as the cluster), applies the migrations with the real command
 *    (`pnpm --filter @storehub/db migrate`) and reads its schema.
 * 2. Reads the schema of the live database with the SAME query, through `kubectl exec` into pod postgres-v2-0.
 *    Read only: the session is forced to `default_transaction_read_only=on` and the query touches pg_catalog only,
 *    so no table data is read or printed.
 * 3. Prints the differences and exits 1 if there are any.
 *
 * Why pg_catalog queries and not `pg_dump --schema-only`: both sides run the very same SQL, so the output does not
 * depend on the pg_dump client version, owners, ACLs, object ordering or dump comments. Definitions come from
 * pg_get_indexdef / pg_get_constraintdef / pg_get_expr, which are Postgres's own canonical form.
 * Column order is ignored on purpose (ALTER TABLE ADD COLUMN appends, a fresh table does not).
 *
 * Usage:
 *   node scripts/schema-drift.mjs staging|prod
 *   node scripts/schema-drift.mjs --namespace storehub-data-prod
 *   node scripts/schema-drift.mjs --target-container <docker container> [--target-db <db>] [--target-user <u>]   (local testing)
 *   add --print to only print the schema of the migrations (no comparison)
 * Needs: docker, pnpm (installed deps), kubectl with access (except for --print / --target-container).
 */
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const IMAGE = 'postgres:17.12-bookworm' // keep equal to docker-compose.yml and the cluster
const SEP = '\u001f'

// One line per object: kind, key, definition. Only objects of schema public (plus extensions).
const SCHEMA_SQL = `
SELECT kind, key, def FROM (
  SELECT 'extension' AS kind, extname::text AS key, '' AS def FROM pg_extension WHERE extname <> 'plpgsql'
  UNION ALL
  SELECT 'table', c.relname::text, c.relkind::text
    FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r','p','v','m','S')
       AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = c.oid AND d.deptype = 'e')
  UNION ALL
  SELECT 'column', c.relname || '.' || a.attname,
         format_type(a.atttypid, a.atttypmod) || CASE WHEN a.attnotnull THEN ' NOT NULL' ELSE ' NULL' END
         || coalesce(' DEFAULT ' || pg_get_expr(ad.adbin, ad.adrelid), '')
         || CASE WHEN a.attidentity <> '' THEN ' IDENTITY ' || a.attidentity::text ELSE '' END
         || CASE WHEN a.attgenerated <> '' THEN ' GENERATED ' || a.attgenerated::text ELSE '' END
    FROM pg_attribute a
    JOIN pg_class c ON c.oid = a.attrelid
    LEFT JOIN pg_attrdef ad ON ad.adrelid = a.attrelid AND ad.adnum = a.attnum
   WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r','p') AND a.attnum > 0 AND NOT a.attisdropped
  UNION ALL
  SELECT 'index', ic.relname::text, pg_get_indexdef(i.indexrelid) || CASE WHEN i.indisvalid THEN '' ELSE ' [INVALID]' END
    FROM pg_index i JOIN pg_class ic ON ic.oid = i.indexrelid
   WHERE ic.relnamespace = 'public'::regnamespace
  UNION ALL
  SELECT 'constraint', c.relname || '.' || k.conname,
         pg_get_constraintdef(k.oid) || CASE WHEN k.convalidated THEN '' ELSE ' [NOT VALID]' END
    FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid
   WHERE c.relnamespace = 'public'::regnamespace
  UNION ALL
  SELECT 'enum', t.typname::text,
         (SELECT string_agg(e.enumlabel, ',' ORDER BY e.enumsortorder) FROM pg_enum e WHERE e.enumtypid = t.oid)
    FROM pg_type t WHERE t.typnamespace = 'public'::regnamespace AND t.typtype = 'e'
  UNION ALL
  SELECT 'trigger', c.relname || '.' || tg.tgname, pg_get_triggerdef(tg.oid)
    FROM pg_trigger tg JOIN pg_class c ON c.oid = tg.tgrelid
   WHERE c.relnamespace = 'public'::regnamespace AND NOT tg.tgisinternal
  UNION ALL
  SELECT 'function', p.oid::regprocedure::text, pg_get_functiondef(p.oid)
    FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace
       AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')
  UNION ALL
  SELECT 'view', c.relname::text, pg_get_viewdef(c.oid)
    FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('v','m')
) s
ORDER BY kind, key;
`

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...opts })
  if (r.error) throw new Error(`${cmd}: ${r.error.message}`)
  return r
}

function must(r, what) {
  if (r.status !== 0) {
    throw new Error(`${what} failed (exit ${r.status}): ${(r.stderr || '').trim().split('\n').slice(-5).join('\n')}`)
  }
  return r.stdout
}

const PSQL_FLAGS = ['-X', '-At', '-F', SEP, '-v', 'ON_ERROR_STOP=1']

/** Runs SCHEMA_SQL through `<prefix> psql ...` (stdin) and returns Map "kind key" -> definition. */
function readSchema(prefix, db, what, user = 'postgres') {
  const [cmd, ...pre] = prefix
  const out = must(run(cmd, [...pre, 'psql', ...PSQL_FLAGS, '-U', user, '-d', db], { input: SCHEMA_SQL }), what)
  const map = new Map()
  // Multi-line definitions (functions, views) are collapsed to a single line before comparing.
  const rows = out.split('\n').filter(Boolean)
  let cur = null
  for (const line of rows) {
    const parts = line.split(SEP)
    if (parts.length >= 3 && /^(extension|table|column|index|constraint|enum|trigger|function|view)$/.test(parts[0])) {
      cur = { id: `${parts[0]} ${parts[1]}`, def: parts.slice(2).join(SEP) }
      map.set(cur.id, cur.def)
    } else if (cur) {
      map.set(cur.id, `${map.get(cur.id)} ${line}`)
    }
  }
  for (const [k, v] of map) map.set(k, v.replace(/\s+/g, ' ').trim())
  return map
}

function readFromMigrations() {
  const name = `schema-drift-${process.pid}`
  must(run('docker', ['run', '-d', '--rm', '--name', name, '-e', 'POSTGRES_PASSWORD=drift', '-e', 'POSTGRES_USER=postgres',
    '-e', 'POSTGRES_DB=storehub', '-p', '127.0.0.1::5432', IMAGE]), 'docker run')
  try {
    // initdb restarts the server once; a TCP connection only works after the final start.
    let ready = false
    for (let i = 0; i < 60 && !ready; i++) {
      const r = run('docker', ['exec', name, 'psql', '-X', '-h', '127.0.0.1', '-U', 'postgres', '-d', 'storehub', '-Atc', 'select 1'])
      ready = r.status === 0
      if (!ready) run('sleep', ['1'])
    }
    if (!ready) throw new Error('throwaway Postgres did not become ready')
    const port = must(run('docker', ['port', name, '5432/tcp']), 'docker port').trim().split('\n')[0].split(':').pop()
    const url = `postgres://postgres:drift@127.0.0.1:${port}/storehub`
    const mig = run('pnpm', ['--filter', '@storehub/db', 'migrate'], { cwd: ROOT, env: { ...process.env, DATABASE_URL: url } })
    must(mig, 'applying migrations (pnpm --filter @storehub/db migrate)')
    return readSchema(['docker', 'exec', '-i', name], 'storehub', 'reading the migrations schema')
  } finally {
    run('docker', ['rm', '-f', name])
  }
}

function usage(msg) {
  if (msg) console.error(msg)
  console.error('Usage: node scripts/schema-drift.mjs staging|prod | --namespace <ns> | --target-container <c> [--target-db <db>] [--target-user <u>] [--print]')
  process.exit(2)
}

const argv = process.argv.slice(2)
let namespace = null
let container = null
let targetDb = 'storehub'
let targetUser = 'postgres'
let printOnly = false
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]
  if (a === 'staging' || a === 'prod') namespace = `storehub-data-${a}`
  else if (a === '--namespace') namespace = argv[++i]
  else if (a === '--target-container') container = argv[++i]
  else if (a === '--target-db') targetDb = argv[++i]
  else if (a === '--target-user') targetUser = argv[++i]
  else if (a === '--print') printOnly = true
  else usage(`Unknown argument: ${a}`)
}
if (!printOnly && !namespace && !container) usage('Say which database to compare: staging, prod, or --target-container.')
if (namespace && !/^[a-z0-9-]+$/.test(namespace)) usage('Invalid namespace.')

try {
  const expected = readFromMigrations()
  if (printOnly) {
    for (const [k, v] of expected) console.log(`${k}\t${v}`)
    process.exit(0)
  }
  const label = namespace ?? `container ${container}`
  const actual = namespace
    ? readSchema(['kubectl', '-n', namespace, 'exec', '-i', 'postgres-v2-0', '--', 'env', 'PGOPTIONS=-c default_transaction_read_only=on'], targetDb, `reading ${namespace}`)
    : readSchema(['docker', 'exec', '-i', '-e', 'PGOPTIONS=-c default_transaction_read_only=on', container], targetDb, `reading ${container}`, targetUser)

  const extra = [] // in the database, not in the migrations
  const missing = [] // in the migrations, not in the database
  const different = []
  for (const [k, v] of actual) {
    if (!expected.has(k)) extra.push([k, v])
    else if (expected.get(k) !== v) different.push([k, expected.get(k), v])
  }
  for (const [k, v] of expected) if (!actual.has(k)) missing.push([k, v])

  console.log(`Schema drift: migrations in repo vs ${label} (${expected.size} vs ${actual.size} objects)`)
  for (const [k, v] of extra) console.log(`  SOBRA en la base (no está en migraciones): ${k}${v ? `\n      ${v}` : ''}`)
  for (const [k, v] of missing) console.log(`  FALTA en la base (las migraciones lo crean): ${k}${v ? `\n      ${v}` : ''}`)
  for (const [k, e, a] of different) console.log(`  DEFINICIÓN DISTINTA: ${k}\n      migraciones: ${e}\n      base:        ${a}`)
  const total = extra.length + missing.length + different.length
  console.log(total === 0 ? 'OK: no differences.' : `DRIFT: ${total} difference(s).`)
  process.exit(total === 0 ? 0 : 1)
} catch (e) {
  console.error(`schema-drift: ${e.message}`)
  process.exit(2)
}
