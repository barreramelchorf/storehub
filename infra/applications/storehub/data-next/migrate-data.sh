#!/usr/bin/env bash
# Copia y verifica los datos de un backend de datos de StoreHub a otro (mismo ambiente).
#
#   migrate-data.sh <namespace-datos> <origen> <destino> [--copy|--verify-only]
#     origen/destino: legacy | v2
#   Para ensayos: SRC_NS / DST_NS permiten origen y destino en namespaces distintos
#   (p. ej. SRC_NS=storehub-data-prod DST_NS=datatest: lee prod sin escribir en él).
#
# legacy = charts Bitnami (postgresql, minio).  v2 = postgres-v2 (oficial) + garage.
# Sirve en los dos sentidos (ida en la ventana, vuelta si hay rollback).
#
# REQUISITO: la app debe estar detenida (API y web en 0 réplicas) y el origen en solo lectura.
# El script NO detiene la app ni cambia la conexión: eso lo hace Pulumi (storehub:dataBackend).
#
# Verificación (sale con código != 0 si algo no coincide):
#   - Postgres: por tabla, número de filas y md5 de todas las filas ordenadas; valores de secuencias.
#   - Archivos: rclone check (tamaño + hash por objeto) en el bucket storehub.
set -euo pipefail

NS=${1:?namespace de datos, p. ej. storehub-data-staging}
SRC=${2:?origen: legacy|v2}
DST=${3:?destino: legacy|v2}
MODE=${4:---copy}
SRC_NS=${SRC_NS:-$NS}
DST_NS=${DST_NS:-$NS}
[[ "$SRC_NS/$SRC" != "$DST_NS/$DST" ]] || { echo "origen y destino iguales"; exit 2; }
RCLONE_IMAGE=docker.io/rclone/rclone:1.76.0
log() { printf '[%s] %s\n' "$(date +%H:%M:%S)" "$*"; }

pg_pod()   { [[ $1 == legacy ]] && echo postgresql-0 || echo postgres-v2-0; }
s3_url()   { [[ $1 == legacy ]] && echo "http://minio.$2.svc.cluster.local:9000" || echo "http://garage.$2.svc.cluster.local:9000"; }
secret_val() { kubectl get secret -n "$1" "$2" -o jsonpath="{.data.$3}" | base64 -d; }
side_ns() { [[ $1 == src ]] && echo "$SRC_NS" || echo "$DST_NS"; }

PSQL='PGPASSWORD="$POSTGRES_PASSWORD" psql -U postgres -d storehub -v ON_ERROR_STOP=1'
psql_in() { # <src|dst> <sql>   (corre psql dentro del pod de ese lado)
  local b ns; [[ $1 == src ]] && b=$SRC || b=$DST; ns=$(side_ns "$1")
  kubectl exec -i -n "$ns" "$(pg_pod "$b")" -- sh -c "$PSQL -Atq" <<<"set timezone to 'UTC'; $2"
}

FINGERPRINT_SQL=$(cat <<'SQL'
select string_agg(line, E'\n' order by line collate "C") from (
  select 'table '||t.schemaname||'.'||t.tablename||' rows='||
    (xpath('/row/c/text()', query_to_xml(format('select count(*) c from %I.%I', t.schemaname, t.tablename), false, true, '')))[1]::text||
    ' md5='||coalesce((xpath('/row/h/text()', query_to_xml(format(
      'select md5(string_agg(x::text, %L order by x::text collate "C")) h from %I.%I x', E'\n', t.schemaname, t.tablename), false, true, '')))[1]::text,'empty') as line
  from pg_tables t where t.schemaname in ('public','drizzle')
  union all
  select 'seq '||schemaname||'.'||sequencename||' last='||coalesce(last_value::text,'null') from pg_sequences where schemaname in ('public','drizzle')
) s;
SQL
)

pg_fqdn() { [[ $1 == legacy ]] && echo "postgresql.$2.svc.cluster.local" || echo "postgres-v2.$2.svc.cluster.local"; }
pg_pass() { [[ $1 == legacy ]] && secret_val "$2" postgresql postgres-password || secret_val "$2" postgres-v2 POSTGRES_PASSWORD; }

copy_postgres() {
  # Siempre con las herramientas del Postgres v2 (17.12): un pg_dump nuevo emite \restrict, que un psql
  # 17.1 no entiende. Las contraseñas viajan por stdin (no en argumentos ni en archivos).
  local tool_ns tool_pod sh dh
  if [[ $DST == v2 ]]; then tool_ns=$DST_NS; else tool_ns=$SRC_NS; fi
  tool_pod=postgres-v2-0
  sh=$(pg_fqdn "$SRC" "$SRC_NS"); dh=$(pg_fqdn "$DST" "$DST_NS")
  log "Postgres: limpiando destino ($DST_NS/$DST) y copiando desde $SRC_NS/$SRC (herramientas de $tool_ns/$tool_pod)"
  psql_in dst "set client_min_messages=warning; drop schema if exists drizzle cascade; drop schema public cascade; create schema public authorization pg_database_owner; grant usage on schema public to public; comment on schema public is 'standard public schema';" >/dev/null
  { pg_pass "$SRC" "$SRC_NS"; echo; pg_pass "$DST" "$DST_NS"; echo; } | kubectl exec -i -n "$tool_ns" "$tool_pod" -- sh -c '
    set -e; read -r SP; read -r DP
    PGPASSWORD="$SP" pg_dump -h "$1" -U postgres --no-owner --no-privileges storehub > /tmp/migrate.sql
    PGPASSWORD="$DP" psql -h "$2" -U postgres -d storehub -q -v ON_ERROR_STOP=1 -f /tmp/migrate.sql >/dev/null
    rm -f /tmp/migrate.sql' sh "$sh" "$dh"
  log "Postgres: copia terminada"
}

guard_source() {
  local t m
  t=$(psql_in src "select count(*) from pg_tables where schemaname='public'")
  m=$(psql_in src "select count(*) from drizzle.__drizzle_migrations" 2>/dev/null || echo 0)
  log "Origen: $t tablas, $m migraciones registradas"
  if [[ ${t:-0} -lt 1 || ${m:-0} -lt 1 ]] && [[ ${ALLOW_EMPTY_SOURCE:-} != yes ]]; then
    log "❌ el origen está vacío: no se copia nada (ALLOW_EMPTY_SOURCE=yes para forzar)"; exit 4; fi
}

verify_postgres() {
  local a b
  a=$(psql_in src "$FINGERPRINT_SQL"); b=$(psql_in dst "$FINGERPRINT_SQL")
  log "Postgres: $(grep -c '^table' <<<"$a") tablas, $(grep -c '^seq' <<<"$a") secuencias en origen; $(grep -c '^table' <<<"$b") tablas en destino"
  if [[ "$a" == "$b" ]]; then log "Postgres: ✅ filas, md5 y secuencias idénticos"; else
    log "Postgres: ❌ DIFERENCIAS"; diff <(echo "$a") <(echo "$b") || true; return 1; fi
}

rclone_run() { # <comando rclone>
  local name="migrate-rclone-$(date +%s)"
  local sak ssk dak dsk
  if [[ $SRC == legacy ]]; then sak=storehub; ssk=$(secret_val "$SRC_NS" minio root-password); else sak=$(secret_val "$SRC_NS" garage GARAGE_DEFAULT_ACCESS_KEY); ssk=$(secret_val "$SRC_NS" garage GARAGE_DEFAULT_SECRET_KEY); fi
  if [[ $DST == legacy ]]; then dak=storehub; dsk=$(secret_val "$DST_NS" minio root-password); else dak=$(secret_val "$DST_NS" garage GARAGE_DEFAULT_ACCESS_KEY); dsk=$(secret_val "$DST_NS" garage GARAGE_DEFAULT_SECRET_KEY); fi
  # el pod corre en el namespace de destino (en un ensayo, nunca se crea nada en el origen)
  local NS=$DST_NS
  kubectl -n "$NS" create secret generic "$name" \
    --from-literal=RCLONE_CONFIG_SRC_TYPE=s3 --from-literal=RCLONE_CONFIG_SRC_PROVIDER=Other --from-literal=RCLONE_CONFIG_SRC_ENDPOINT="$(s3_url "$SRC" "$SRC_NS")" \
    --from-literal=RCLONE_CONFIG_SRC_REGION=us-east-1 --from-literal=RCLONE_CONFIG_SRC_FORCE_PATH_STYLE=true \
    --from-literal=RCLONE_CONFIG_SRC_ACCESS_KEY_ID="$sak" --from-literal=RCLONE_CONFIG_SRC_SECRET_ACCESS_KEY="$ssk" \
    --from-literal=RCLONE_CONFIG_DST_TYPE=s3 --from-literal=RCLONE_CONFIG_DST_PROVIDER=Other --from-literal=RCLONE_CONFIG_DST_ENDPOINT="$(s3_url "$DST" "$DST_NS")" \
    --from-literal=RCLONE_CONFIG_DST_REGION=us-east-1 --from-literal=RCLONE_CONFIG_DST_FORCE_PATH_STYLE=true \
    --from-literal=RCLONE_CONFIG_DST_ACCESS_KEY_ID="$dak" --from-literal=RCLONE_CONFIG_DST_SECRET_ACCESS_KEY="$dsk" >/dev/null
  kubectl -n "$NS" run "$name" --image="$RCLONE_IMAGE" --restart=Never --quiet \
    --overrides="{\"spec\":{\"securityContext\":{\"runAsUser\":1000,\"runAsNonRoot\":true},\"containers\":[{\"name\":\"r\",\"image\":\"$RCLONE_IMAGE\",\"envFrom\":[{\"secretRef\":{\"name\":\"$name\"}}],\"command\":[\"sh\",\"-c\",\"$1\"]}]}}" >/dev/null
  local phase=""
  for _ in $(seq 1 120); do phase=$(kubectl -n "$NS" get pod "$name" -o jsonpath='{.status.phase}' 2>/dev/null); [[ $phase == Succeeded || $phase == Failed ]] && break; sleep 2; done
  kubectl -n "$NS" logs "$name" 2>&1 | grep -v 'Config file' || true
  kubectl -n "$NS" delete pod "$name" --wait=false >/dev/null 2>&1; kubectl -n "$NS" delete secret "$name" >/dev/null 2>&1
  [[ $phase == Succeeded ]]
}

copy_files()   { log "Archivos: espejo (rclone sync) del bucket storehub $SRC → $DST"; rclone_run "n=\$(rclone lsf src:storehub -R --files-only | wc -l); echo objetos-en-origen=\$n; if [ \$n -eq 0 ] && [ '${ALLOW_EMPTY_SOURCE:-}' != yes ]; then echo ORIGEN-VACIO; exit 5; fi; rclone sync src:storehub dst:storehub --checksum --s3-no-check-bucket -q && echo copia-ok"; }
verify_files() {
  log "Archivos: verificando"
  rclone_run "echo origen \$(rclone size src:storehub --json); echo destino \$(rclone size dst:storehub --json); rclone check src:storehub dst:storehub" \
    && log "Archivos: ✅ rclone check sin diferencias" || { log "Archivos: ❌ DIFERENCIAS"; return 1; }
}

T0=$(date +%s)
log "Origen $SRC_NS/$SRC → destino $DST_NS/$DST ($MODE)"
guard_source
if [[ $MODE == --copy ]]; then copy_postgres; copy_files; fi
verify_postgres
verify_files
log "Listo en $(( $(date +%s) - T0 )) s"
