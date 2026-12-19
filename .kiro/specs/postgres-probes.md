# Sondas de Postgres y Redis: reinicios de Postgres y errores `queue error` en el worker

Estado: **arreglo propuesto en Pulumi, sin aplicar en ningún ambiente**. Datos leídos el 2026-12-19 (solo lectura: kubectl, `ssh` de lectura, `pulumi preview`).
Sin IPs, sin tokens, sin datos de clientes.

Convenciones: **[V]** = verificado con una medición o lectura directa. **[I]** = inferencia razonada. **[N]** = no verificado.

## 1. Qué pasó

- **[V]** Los 21 `queue error` de 2026-12-19 20:01 UTC los provocó un reinicio de Postgres, no una falla de Postgres. El log previo muestra
  `received fast shutdown request` a las 20:01:18, apagado ordenado, checkpoint ok. El kubelet lo mató porque la sonda `liveness`
  (`pg_isready`, `timeoutSeconds` 1 por omisión, 3 fallas seguidas) venció.
- **[V]** El corte que vio el worker duró unos 6 s (errores entre 20:01:18 y 20:01:24; Postgres arrancó otra vez a las 20:01:22).
- **[V]** Postgres no estaba saturado ni corrupto. Redis nunca se reinició, pero su sonda `readiness` también vence (916 veces en prod).
- **[V]** `restartCount`: Postgres prod 2, staging 1 en 20 días. Cada reinicio de prod es una caída para todos los pods que usan la base.

## 2. Causa raíz

Tres cosas se suman. Las dos primeras las arregla este cambio.

1. **`pg_isready` es un script Perl en la imagen Debian de Postgres. [V]**
   `/usr/bin/pg_isready` es un enlace a `/usr/share/postgresql-common/pg_wrapper` (`#!/usr/bin/perl`), que luego ejecuta el binario real.
   Dentro del pod de prod, 20 ejecuciones seguidas: wrapper 3.4 s en total (0.86 s user + 0.42 s sys de CPU),
   binario directo `/usr/lib/postgresql/17/bin/pg_isready` 1.1 s (0.08 s user + 0.14 s sys). Unos 65 ms de CPU contra unos 11 ms.
   En Docker local con `--cpus 0.5`: 41 ms contra 11 ms por llamada.
2. **El CPU del contenedor (500m) se reparte entre Postgres y la sonda. [V]**
   Con el contenedor casi en reposo, 7 de 65 periodos CFS quedaron limitados en 10 s. Mientras corría el bucle del wrapper, 68 de 71 periodos (4.95 s limitados en 7 s).
   Con 1 s de plazo y esa limitación, basta un pico para vencer 3 sondas seguidas.
3. **El nodo ejecuta las sondas `exec` con lentitud y a destiempo. [V + I]**
   - 2,816 `ExecSync ... DeadlineExceeded` en el journal de k3s entre 2026-12-16 y 2026-12-19, en todos los contenedores con sonda `exec`.
   - Por minuto de la hora, la línea base es de 11 a 40 fallas por minuto de la hora acumuladas en esos 3 días (~0.2-0.6 por cada hora); hay picos a las **:00 (313)**, **:17 (259)**, **:30 (184)**, y a las **:10, :20, :40, :50 (95-124)**.
   - **:17** coincide con `/etc/cron.hourly/free` (`echo 1 > /proc/sys/vm/drop_caches`) y `/etc/cron.hourly/fstrim` (`fstrim /`), ambos de la imagen del VPS (fechados 2026-01-29). Se ejecutan cada hora a los :17 (`/etc/crontab`). **[V]** que ocurren a esa hora; **[I]** que tienen relación causal con los picos (vaciar la caché de páginas obliga a releer del disco los binarios y librerías de cada sonda; no medí su efecto aislado).
   - **:00, :30 y los múltiplos de 10: [N]**, no encontré qué los provoca. No son timers de systemd (solo `sysstat-collect` cada 10 min, `logrotate` y `dpkg-db-backup` a las 00:00 CET), ni crontab, ni CronJobs de k8s (no hay). Los crons de pg-boss son `*/15`, `:07` y `*/10` (`apps/api/src/worker.ts`): el `*/10` coincide con los picos de :10, :20, :40, :50, pero `*/15` y `:07` no muestran pico, así que no puedo atribuírselos.
   - Con `pidstat` a 1 s en una ventana de :40 (23:39:55 CET): el proceso que más CPU usa es `k3s server` (kubelet), 30-125 % con mucho tiempo de sistema, y un `next-server` con hasta 79 % de espera por CPU (límite del pod web). El nodo está 70-85 % ocioso en total (`sar`, sin `steal`, `iowait` <1 %). No hay saturación global.
   - **[V]** hay 855 procesos zombie en el nodo (737 + 118): `redis-server` es PID 1 de su contenedor, no recoge hijos, y cada sonda `redis` vencida deja huérfanos a `redis-cli` y `grep`. No explican la lentitud, pero crecen sin tope hasta que se reinicia el pod.

### Hipótesis descartadas o no probadas

| Hipótesis | Resultado |
|---|---|
| (a) Trabajos a la hora en punto (pg-boss, CronJobs, crontab, timers) | **Parcial.** Hay picos de fallas a horas fijas, pero solo identifiqué como causa probable `drop_caches` + `fstrim` de los :17. Los de :00/:30 quedan sin explicar. |
| (b) Throttling CFS | **Confirmado como agravante** (sección 2.2). En prod, el contenedor de Postgres tiene pocos periodos limitados en total (5,234 de 45,505, 11 %); el de staging tiene muchísimos más (768,442). |
| (c) I/O de disco | **No hay evidencia** en `sar` (`iowait` <1 %, sin `steal`). Sin medir los :17 en detalle. |
| Saturación de CPU del nodo | **Descartada** (85 % ocioso, `load` 0.9-3.5 sobre 4 vCPU). |

### Sobre `connection timeout` del worker (2026-12-18 19:00Z y 2026-12-19 01:00Z)

**[V]** pg-boss 12.41.0 fija `connectionTimeoutMillis = 10000` en su pool (`dist/db.js:30`); el error significa que abrir una conexión a Postgres tardó más de 10 s, 2 veces en 72 h, cerca de la hora en punto.
**[I]** es el mismo estancamiento del nodo que afecta a las sondas, y no un problema del pool. **No cambio el plazo**: subirlo solo escondería el estancamiento. `packages/db` usa `postgres(..., { max: 10 })` con el `connect_timeout` por omisión de postgres.js (30 s).

## 3. Cambio propuesto (`infra/applications/storehub/data-v2/index.ts`)

| Qué | Antes | Después | Por qué |
|---|---|---|---|
| Postgres, comando de las sondas | `pg_isready` (Perl) | `/usr/lib/postgresql/<mayor>/bin/pg_isready`, `<mayor>` sale de la imagen fijada | ~6× menos CPU por sonda |
| Postgres `readiness` | timeout 1 s, periodo 5 s, umbral 3 | timeout 5 s, periodo 5 s, umbral 3 | sigue sacando del Service a un Postgres roto en ≤ ~20 s |
| Postgres `liveness` | timeout 1 s, periodo 20 s, umbral 3 (reinicia a ~60 s) | timeout 10 s, periodo 30 s, umbral 6 (reinicia a ~3 min) | matar un Postgres lento es peor que esperar |
| Postgres `startupProbe` | no había (`initialDelaySeconds: 30`) | periodo 5 s, umbral 60 (hasta 5 min) | recuperación tras un crash no la mata la liveness; sustituye al retraso fijo |
| Postgres CPU límite | 500m | 1000m (request sigue en 100m) | la sonda y las consultas comparten la cuota; el nodo tiene 4 vCPU y está ocioso |
| Redis `readiness` | `sh -c 'redis-cli -a ... \| grep -q PONG'`, timeout 1 s | `sh -c '[ "$(REDISCLI_AUTH=... redis-cli ping)" = PONG ]'`, timeout 5 s, umbral 3 | sin tubería no quedan zombies; la contraseña sigue fuera de `argv`; se compara la respuesta porque `redis-cli` sale con 0 ante `NOAUTH`/`LOADING` |

No se tocó: la `liveness` de Redis (ya es `tcpSocket`), Garage, límite de CPU de Redis (200m), pool de conexiones.

### Alternativas consideradas

- **Solo subir `timeoutSeconds`.** Sirve poco: la sonda sigue costando 65 ms de CPU y compitiendo por la cuota.
- **`tcpSocket` para Postgres.** Casi no cuesta CPU ni pasa por `ExecSync`, pero una conexión TCP se acepta aunque Postgres siga en recuperación ("starting up"); `readiness` marcaría listo a un Postgres que rechaza consultas. Se descarta para `readiness`. **Para `liveness` sería válida** y es la opción de reserva si las fallas siguen (sección 6).
- **Quitar el límite de CPU.** Más simple, pero pierde la protección ante una consulta descontrolada. Se prefirió subirlo a 1 core.
- **Arreglar el host (`/etc/cron.hourly/free` y `fstrim`).** Lo más probable es que ayude, pero es un cambio en el servidor y no lo apliqué. Ver sección 7.

## 4. Casos límite

1. **Aplicar reinicia Postgres y Redis.** La plantilla del StatefulSet cambia, así que Kubernetes borra y recrea el pod (`updateStrategy` RollingUpdate con `partition 0`, `podManagementPolicy` OrderedReady, 1 réplica: no hay otra réplica que atienda). **[V]** (lectura del StatefulSet de prod). El corte que midió el incidente fue de ~6 s; una actualización también incluye la espera de la `startupProbe` (periodo 5 s), así que estimo 10 a 30 s. **[N]** no lo medí; se mide en staging.
2. **Tag de producción = aplicación automática.** CI hace `pulumi up` en prod al empujar un tag `vX.Y.Z`. El primer tag posterior a que este cambio llegue a `main` reiniciará Postgres y Redis de prod sin más aviso. Hay que coordinar el tag con la ventana (o aplicar este cambio antes, con el tag como único paso).
3. **Detección más lenta de un Postgres realmente caído. [I]**
   - Postgres que **termina** (crash, OOM): el kubelet lo reinicia de inmediato; no depende de ninguna sonda.
   - Postgres **colgado** que no responde: sale del Service en ≤ ~20 s (3 fallas × 5 s de periodo y plazo; antes ~15 s). Lo reinicia la `liveness` a ~3 min + 10 s (antes ~60 s).
   - Postgres **arrancando**: la `startupProbe` espera hasta 5 min antes de reiniciarlo. Durante ese tiempo no está en el Service.
   - Redis `readiness`: 3 fallas × 10 s ≈ 30 s (+ hasta 5 s por sonda colgada); sin cambio relevante.
4. **Staging y prod comparten el mismo código y no hay valores por stack.** `pulumi preview` muestra el mismo diff en ambos: 2 StatefulSets (`postgres-v2`, `redis-v2`) actualizados, 25 recursos sin cambio en staging y 28 en prod. Las versiones del YAML (`9e2f3af`, `v0.57.1`) coinciden con las imágenes en ejecución, así que no hay retroceso de la app. Pero staging se aplica solo: un push a `main` hará `pulumi up` y reiniciará su Postgres.
5. **El comando directo depende de la versión mayor de la imagen.** Está derivada de `DATA_V2_IMAGES.postgres`; si la imagen pasa a otra versión mayor, la ruta cambia sola. Si la imagen deja de ser Debian (Alpine), la ruta no existe y la sonda falla: la imagen ya está fijada a Debian por la colación de texto (comentario del archivo).
6. **Los zombis actuales** (737 en staging, 118 en prod) desaparecen al reiniciarse el pod de Redis.
7. **No activar `ufw` en el host** (SEC-018): rompe la red de k3s. Este cambio no toca el firewall.

## 5. Verificación hecha

- **[V]** `npx tsc --noEmit` en `infra/` pasa (con `npm ci`).
- **[V]** `pulumi preview --diff` en staging y prod (solo lectura): solo los 2 StatefulSets cambian.
- **[V]** En Docker local (imágenes `postgres:17.12-bookworm` y `redis:7.4.12-bookworm`, contraseñas falsas): el binario directo sale con 0 si acepta conexiones y con 2 si no hay respuesta; la sonda nueva de Redis sale con 0 con la contraseña correcta y con 1 con una incorrecta.
- **[N]** No se aplicó nada en staging ni en prod. No medí el corte real de un reinicio por Pulumi. No probé una sonda `LOADING` real de Redis. No probé en navegador (el cambio no toca `apps/web`).

## 6. Plan de aplicación

### Staging (solo con autorización de Fernando o del Kiro integrador)

1. `git pull --rebase origin main`; `pulumi config get -s staging version` debe ser igual a la imagen en ejecución.
2. `pulumi preview -s staging --diff`: solo 2 StatefulSets.
3. Abrir un registro de la hora y aplicar (`pulumi up -s staging` o push a `main`).
4. Medir: segundos entre `Killing` y `Ready` de `postgres-v2-0` (`kubectl get events -n storehub-data-staging --sort-by=.lastTimestamp`); `queue error` del worker de staging.
5. Esperar 24 h y comparar: `kubectl get events -n storehub-data-staging | grep Unhealthy` (el contador no debe subir), `restartCount`, y `journalctl -u k3s | grep -c ExecSync`.

### Producción (la ejecuta Fernando, con la caja de Xalli cerrada)

1. **Antes:** respaldo `pg_dump -Fc`, `pg_restore -l`, copia al VPS y `sha256sum -c` (notas privadas de operación).
2. `git pull --rebase origin main`; `pulumi config get -s prod version` igual a la imagen en ejecución (si es más viejo, `pulumi up` retrocede la app: parar).
3. `pulumi preview -s prod --diff`: solo `postgres-v2` y `redis-v2` (2 updates, 28 sin cambio).
4. `pulumi up -s prod`. Si se hace con el tag, no hacerlo antes de la ventana.
5. **Verificar:**
   - `kubectl get pods -n storehub-data-prod` (1/1 Ready, tiempo hasta Ready).
   - `kubectl get sts postgres-v2 -n storehub-data-prod -o jsonpath='{.spec.template.spec.containers[0].startupProbe}'` presente y `limits.cpu` = 1.
   - `kubectl logs -n storehub-prod <worker>` solo con `queue error` durante el reinicio; luego `google reconcile` normal.
   - API: `/health` de los 2 pods y un `GET` público; un `kubectl exec postgres-v2-0 -- pg_isready -U postgres`.
   - Zombies de Redis: `ssh contabo 'ps -eo stat | grep -c ^Z'` baja a casi 0.
6. **Observar 24 h:** eventos `Unhealthy` de `storehub-data-prod` sin crecer; `restartCount` sin subir.
7. **Rollback:** `git revert` del commit y `pulumi up -s prod` (otro reinicio de ~10-30 s). No hay migraciones ni datos involucrados: los PVC son `Retain` y no se tocan.

### Si las fallas de sonda siguen después del cambio

Primero quitar `drop_caches` y `fstrim` del host (sección 7). Si no basta, pasar la `liveness` de Postgres a `tcpSocket` (casi sin CPU).

## 7. Cambios en el host que **no** hice (decisión de Fernando)

- `/etc/cron.hourly/free` (`echo 1 > /proc/sys/vm/drop_caches`): no tiene razón de ser en un nodo con 4 GB de caché útil. Quitarle el permiso de ejecución (`chmod -x`) basta y es reversible.
- `/etc/cron.hourly/fstrim`: el disco ya se monta con `discard` y existe `fstrim.timer` semanal; el `fstrim /` por hora es redundante.
- Antes de tocarlos, medir 24 h de `ExecSync ... DeadlineExceeded` por minuto de la hora (comando de la sección 2) y comparar.
