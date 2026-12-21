#!/usr/bin/env node
/**
 * Internal feature flags per store (table feature_flags, migration 0055). Not a platform field and not a screen: the
 * developers switch them with this script, after the change is deployed and the migration applied.
 *
 * Usage:
 *   node scripts/feature-flag.mjs <staging|prod|--target-container X> <store-slug> <flag> <on|off|status> [--note "..."] [--yes]
 *   flags: point-server-order
 *   --yes            required to switch a flag in prod (status never needs it)
 *   --target-db      database name (default storehub)
 *   --target-user    database user (default postgres in the cluster, storehub in a local container)
 *
 * It runs psql through `kubectl exec` into postgres-v2-0 of namespace storehub-data-<env>, or `docker exec` into a local
 * container. on/off writes the flag and one audit_log row for the store (`feature_flag_changed`: who, old and new value,
 * note) in ONE transaction, and prints the state before and after. An unknown flag or store is refused (nothing is
 * written); asking for the state a flag already has changes nothing. The API reads the flag with a 5 s cache per process,
 * so the change reaches every replica within about 5 seconds.
 */
import { spawnSync } from 'node:child_process'
import os from 'node:os'

const FLAGS = { 'point-server-order': 'point_server_order' }
const SEP = '\u001f'

function fail(msg, code = 2) {
  console.error(`feature-flag: ${msg}`)
  process.exit(code)
}

function usage(msg) {
  if (msg) console.error(msg)
  console.error('Usage: node scripts/feature-flag.mjs <staging|prod|--target-container X> <store-slug> <flag> <on|off|status> [--note "..."] [--yes]')
  console.error(`Flags: ${Object.keys(FLAGS).join(', ')}`)
  process.exit(2)
}

const argv = process.argv.slice(2)
let env = null, container = null, db = 'storehub', dbUser = null, note = '', yes = false
const positional = []
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]
  if (a === '--target-container') container = argv[++i]
  else if (a === '--target-db') db = argv[++i]
  else if (a === '--target-user') dbUser = argv[++i]
  else if (a === '--note') note = argv[++i] ?? ''
  else if (a === '--yes') yes = true
  else if (a.startsWith('--')) usage(`Unknown option: ${a}`)
  else positional.push(a)
}
if (positional[0] === 'staging' || positional[0] === 'prod') env = positional.shift()
if (!env && !container) usage('Say where: staging, prod or --target-container <name>.')
if (env && container) usage('Choose staging|prod OR --target-container, not both.')
const [slug, flagArg, action] = positional
if (positional.length !== 3) usage('Expected: <store-slug> <flag> <on|off|status>.')
if (!Object.hasOwn(FLAGS, flagArg)) fail(`Unknown flag "${flagArg}". Known: ${Object.keys(FLAGS).join(', ')}.`)
if (!['on', 'off', 'status'].includes(action)) usage('The action is on, off or status.')
if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(slug)) fail('Invalid store slug.')
if (container && !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(container)) fail('Invalid container name.')
if (note.length > 300) fail('The note is too long (300 characters at most).')
if (env === 'prod' && action !== 'status' && !yes) fail('Production needs --yes. Check the store and the state first with "status".', 1)
if (!dbUser) dbUser = env ? 'postgres' : 'storehub'
const flag = FLAGS[flagArg]
const by = `${os.userInfo().username}@${os.hostname()}`

const base = env
  ? ['kubectl', '-n', `storehub-data-${env}`, 'exec', '-i', 'postgres-v2-0', '--']
  : ['docker', 'exec', '-i', container]
const where = env ? `${env} (storehub-data-${env})` : `container ${container}`

/** Runs a psql script (stdin) with psql variables (-v), no shell involved. Returns stdout. */
function psql(script, vars, { readOnly = false } = {}) {
  const [cmd, ...pre] = base
  const prefix = readOnly ? [...pre, 'env', 'PGOPTIONS=-c default_transaction_read_only=on'] : pre
  const varArgs = Object.entries(vars).flatMap(([k, v]) => ['-v', `${k}=${v}`])
  const r = spawnSync(cmd, [...prefix, 'psql', '-X', '-At', '-F', SEP, '-v', 'ON_ERROR_STOP=1', ...varArgs, '-U', dbUser, '-d', db], { input: script, encoding: 'utf8' })
  if (r.error) fail(`${cmd}: ${r.error.message}`)
  if (r.status !== 0) fail(`psql failed (exit ${r.status}): ${(r.stderr || '').trim().split('\n').slice(-4).join('\n')}`, 1)
  return r.stdout
}

/** Store + current state of the flag. Read only. */
function readState() {
  const out = psql(
    `SELECT t.id, t.name, coalesce(f.enabled, false), coalesce(f.updated_at::text, ''), coalesce(f.updated_by, ''), coalesce(f.note, ''), (f.tenant_id IS NOT NULL), (SELECT count(*) FROM users u WHERE u.tenant_id = t.id AND u.active)
       FROM tenants t LEFT JOIN feature_flags f ON f.tenant_id = t.id AND f.flag = :'flag'
      WHERE t.slug = :'slug';`,
    { slug, flag }, { readOnly: true },
  ).trim()
  if (!out) fail(`Unknown store "${slug}" in ${where}. Nothing was changed.`, 1)
  const [id, name, enabled, updatedAt, updatedBy, lastNote, hasRow, activeUsers] = out.split('\n')[0].split(SEP)
  return { id, name, enabled: enabled === 't', updatedAt, updatedBy, lastNote, hasRow: hasRow === 't', activeUsers: Number(activeUsers) }
}

const show = (label, s) =>
  console.log(`${label}: ${flagArg} = ${s.enabled ? 'ON' : 'OFF'}${s.hasRow ? ` (cambiado ${s.updatedAt} por ${s.updatedBy}${s.lastNote ? `, nota: ${s.lastNote}` : ''})` : ' (sin fila: apagado por defecto)'}`)

const before = readState()
console.log(`Tienda: ${before.name} (${slug}) en ${where}`)
show('Antes', before)
if (action === 'status') process.exit(0)

const want = action === 'on'
if (before.enabled === want) {
  console.log(`Sin cambios: ya estaba ${want ? 'ON' : 'OFF'}.`)
  process.exit(0)
}

if (before.activeUsers === 0) fail('The store has no active user to attach the audit row to. Nothing was changed.', 1)

// One transaction: the flag row and the audit row. audit_log.user_id is required, so the row is attributed to the store's
// oldest active user; who really did it is in the payload (`by`).
psql(`
BEGIN;
INSERT INTO feature_flags (tenant_id, flag, enabled, updated_at, updated_by, note)
  VALUES (:'tid', :'flag', :'want'::boolean, now(), :'by', NULLIF(:'note', ''))
  ON CONFLICT (tenant_id, flag) DO UPDATE SET enabled = EXCLUDED.enabled, updated_at = now(), updated_by = EXCLUDED.updated_by, note = EXCLUDED.note;
INSERT INTO audit_log (tenant_id, user_id, event_type, entity_type, entity_id, payload)
  SELECT :'tid', u.id, 'feature_flag_changed', 'feature_flag', :'flag',
         jsonb_build_object('flag', :'flag', 'old', :'old'::boolean, 'new', :'want'::boolean, 'by', :'by', 'note', :'note')
    FROM users u WHERE u.tenant_id = :'tid' AND u.active ORDER BY u.created_at LIMIT 1;
COMMIT;
`, { tid: before.id, flag, want: String(want), old: String(before.enabled), by, note })

const after = readState()
show('Después', after)
if (after.enabled !== want) fail('The flag did not end in the requested state.', 1)
console.log('Listo. La API lo ve en unos 5 segundos (caché por proceso).')
