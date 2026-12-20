# Sondas de Postgres y Redis: reinicios de Postgres y errores `queue error` en el worker

Estado: **arreglo propuesto en Pulumi, sin aplicar en ningún ambiente**. Datos del 2026-12-19 y 2026-12-20 (lectura en prod y staging; pruebas en un namespace desechable que ya se borró).
Sin IPs, sin tokens, sin datos de clientes.

Convenciones: **[V]** = verificado con una medición o lectura directa. **[I]** = inferencia razonada. **[N]** = no verificado.

## 0. Resumen

- El reinicio de Postgres del 2026-12-19 20:01 UTC lo causó la sonda `liveness`, no una falla de la base. **[V]**
- Dos causas medidas: `pg_isready` es un script Perl (≈6× más CPU que el binario), y el nodo ejecuta las sondas `exec` con lentitud en picos que coinciden con los crons del worker y con `drop_caches` + `fstrim` de los :17.
- **Demostrado en laboratorio (sección 6):** con la configuración vieja, un retraso de 1.5 s en la sonda ya provoca reinicio a ~1 min. Con la nueva, el reinicio solo ocurre si la sonda tarda más de 10 s durante ~3 min.
- **Corte medido al aplicar:** 2 a 13 s, típico 3 a 8 s (sección 7). El cliente (`postgres.js`, `max: 10`) se recupera solo en 14 de 14 pruebas.
- **Cambio respecto al primer informe:** quité el aumento del límite de CPU (1000m). El laboratorio muestra que la sonda con el binario directo pasa con el límite viejo (500m) aun con 94 % de los periodos limitados. Y la `startupProbe` ahora sondea cada 1 s, porque con 5 s el pod tardaba 6 s en estar listo, contra 2 a 3 s.

## 1. Qué pasó

- **[V]** Los 21 `queue error` de 2026-12-19 20:01 UTC los provocó un reinicio de Postgres. El log previo muestra `received fast shutdown request` a las 20:01:18, apagado ordenado, checkpoint ok. El kubelet lo mató porque la sonda `liveness` (`pg_isready`, `timeoutSeconds` 1 por omisión, 3 fallas seguidas) venció.
- **[V]** El corte que vio el worker duró unos 6 s (errores entre 20:01:18 y 20:01:24; Postgres volvió a arrancar a las 20:01:22).
- **[V]** Postgres no estaba saturado ni corrupto. Redis nunca se reinició, pero su sonda `readiness` también vence (916 veces en prod).
- **[V]** `restartCount`: Postgres prod 2, staging 1 en 20 días.

## 2. Causa raíz

1. **`pg_isready` es un script Perl en la imagen Debian. [V]** `/usr/bin/pg_isready` es un enlace a `/usr/share/postgresql-common/pg_wrapper` (`#!/usr/bin/perl`). En el pod de prod, 20 ejecuciones: wrapper 3.4 s (0.86 s user + 0.42 s sys), binario directo 1.1 s (0.08 s user + 0.14 s sys). Latencia por llamada en un contenedor en reposo del laboratorio: wrapper 94 a 302 ms (mediana ≈130), binario directo 15 a 108 ms (mediana ≈27).
2. **La sonda comparte la cuota de CPU del contenedor. [V]** En prod, con el contenedor casi en reposo se limitaron 7 de 65 periodos CFS en 10 s. Con el bucle del wrapper corriendo, 68 de 71.
3. **El nodo ejecuta las sondas `exec` con lentitud a horas fijas. [V + I]** Ver sección 8.

### Hipótesis del encargo

| Hipótesis | Resultado |
|---|---|
| (a) Trabajos programados | **Parcial.** Los picos de fallas siguen los crons del worker (`*/10`, `*/15`) y los `:17` del host (`drop_caches`, `fstrim`). No identifiqué qué sostiene la contención al inicio de cada hora. |
| (b) Throttling CFS | **Confirmado como agravante** (2.2 y laboratorio). |
| (c) I/O de disco | **Sin evidencia** (`sar`: `iowait` < 1 %, sin `steal`). |
| Saturación de CPU del nodo | **Descartada** (85 % ocioso en promedio). Pero hay contención breve de CPU a horas fijas (sección 8). |

### Sobre `connection timeout` del worker

**[V]** pg-boss 12.41.0 fija `connectionTimeoutMillis = 10000` en su pool (`dist/db.js:30`). El error significa que abrir una conexión a Postgres tardó más de 10 s (2 veces en 72 h, cerca de la hora en punto). **[I]** Es el mismo estancamiento del nodo. **No cambio el plazo**: subirlo solo escondería el problema. `packages/db` usa `postgres(..., { max: 10 })` con el `connect_timeout` por omisión de postgres.js (30 s).

## 3. Cambio propuesto (`infra/applications/storehub/data-v2/index.ts`)

| Qué | Antes | Después | Por qué |
|---|---|---|---|
| Postgres, comando de las sondas | `pg_isready` (Perl) | `/usr/lib/postgresql/<mayor>/bin/pg_isready`, `<mayor>` sale de la imagen fijada | ≈4× menos latencia, ≈6× menos CPU |
| Postgres `readiness` | timeout 1 s, periodo 5 s, umbral 3 | timeout 5 s, periodo 5 s, umbral 3 | tolera hasta 5 s de retraso sin efecto |
| Postgres `liveness` | timeout 1 s, periodo 20 s, umbral 3 (reinicia a ~60 s) | timeout 10 s, periodo 30 s, umbral 6 (reinicia a ~3 min) | matar un Postgres lento es peor que esperar |
| Postgres `startupProbe` | no había (`initialDelaySeconds: 30`) | **periodo 1 s**, timeout 5 s, umbral 300 (≥ 5 min) | sustituye al retraso fijo; con periodo de 5 s el pod tardaba 4 s más en estar listo |
| Postgres CPU límite | 500m | **sin cambio** | la prueba de estrés (sección 6.2) muestra que no hace falta |
| Redis `readiness` | `sh -c 'redis-cli -a ... \| grep -q PONG'`, timeout 1 s | `sh -c '[ "$(REDISCLI_AUTH=... redis-cli ping)" = PONG ]'`, timeout 5 s, umbral 3 | sin tubería no quedan zombies |

No se tocó: `liveness` de Redis (ya es `tcpSocket`), Garage, límite de CPU de Redis, pool de conexiones.

### Alternativas descartadas

- **Solo subir `timeoutSeconds`.** La sonda seguiría costando 65 ms de CPU.
- **`tcpSocket` para `readiness`.** Una conexión TCP se acepta aunque Postgres siga en recuperación ("starting up"). Queda como reserva para la `liveness`.
- **Subir o quitar el límite de CPU.** Medido innecesario para pasar la sonda (6.2). Sigue siendo una decisión de rendimiento aparte, sin evidencia hoy.
- **`preStop` con `CHECKPOINT`, `pg_ctl -m fast stop` o más `terminationGracePeriodSeconds`.** Medido sin efecto (sección 7.3).

## 4. Casos límite

1. **Aplicar reinicia Postgres y Redis.** `updateStrategy` RollingUpdate (`partition 0`), `podManagementPolicy` OrderedReady, 1 réplica: no hay otra réplica que atienda. **[V]** El corte medido está en la sección 7.
2. **Un tag de producción aplica este cambio solo.** CI hace `pulumi up` en prod al empujar `vX.Y.Z`. El primer tag posterior a que esto llegue a `main` reinicia Postgres y Redis de prod. Hay que hacerlo en la ventana. Un push a `main` hace lo mismo en staging.
3. **Detección más lenta de un Postgres realmente caído.**
   - Postgres que **termina** (crash, OOM): el kubelet lo reinicia de inmediato; no depende de ninguna sonda.
   - Postgres **colgado** (la sonda no responde): sale del Service a los **~40 s** (**[V]** medido en laboratorio: 39 s con una sonda de 12 s; antes ~16 s). Lo reinicia la `liveness` a los **~3 min** (**[V]** 183 s medidos; antes ~60 s).
   - Postgres que **falla rápido** (rechaza o no responde de inmediato): 3 fallas × 5 s ≈ 15 s, igual que antes (**[V]** 16 s medidos con la configuración vieja; **[I]** igual en la nueva, no medido).
   - Postgres **arrancando**: la `startupProbe` espera hasta 5 min antes de reiniciarlo. Durante ese tiempo no está en el Service.
   - Redis `readiness`: ≈30 s, sin cambio relevante.
4. **Staging y prod comparten el código y no hay valores por stack.** `pulumi preview --diff` (solo lectura, con la versión final de esta rama) muestra lo mismo en ambos: 2 StatefulSets actualizados (`postgres-v2`, `redis-v2`), sin cambio de CPU; 25 recursos sin cambio en staging y 28 en prod. Las versiones del YAML coinciden con las imágenes en ejecución (staging `33b7726`, prod `v0.58.0`).
5. **La ruta del binario depende de la versión mayor de la imagen.** Está derivada de `DATA_V2_IMAGES.postgres`. Si la imagen deja de ser Debian, la ruta no existe y la sonda falla.
6. **Zombis actuales** (737 en staging, 118 en prod): desaparecen al reiniciarse el pod de Redis.
7. **No activar `ufw` en el host** (SEC-018). Este cambio no toca el firewall.
8. **Redis es opcional para la app.** `apps/api/src/lib/redis.ts` salta la comprobación ("fail open") si Redis no responde, con `commandTimeout` de 300 ms. Reiniciarlo no frena ventas ni escaneos.

## 5. Laboratorio

Namespace `probe-lab`, borrado al final (**[V]** se comprobó que no quedan namespace, pods, PV ni directorios de volumen en el nodo; Postgres de prod sigue con `restartCount` 2).
Imagen `postgres:17.12-bookworm`, contraseñas falsas, `emptyDir` salvo la parte 7 (PVC `local-path` de 1 Gi). Cuota del namespace: 4 CPU de límite, 12 pods. Todo el estrés corrió **dentro** de contenedores con límite de CPU.

- **A (vieja):** `pg_isready` por el wrapper, timeout 1 s, liveness 20 s × 3 (retraso inicial 30 s), readiness 5 s × 3, CPU 500m.
- **B (nueva):** binario directo, `startupProbe`, readiness timeout 5 s × 3, liveness 30 s × 6 con timeout 10 s, CPU 1000m.
- **C (variante añadida):** igual que B con el límite viejo de 500m, para separar el efecto del binario del efecto del límite.
- Para inyectar lentitud, la sonda se envuelve con `sh -c 'sleep $(cat /tmp/delay); exec <sonda>'` y el retraso se cambia sin recrear el pod.

## 6. Resultados de las sondas

### 6.1 Retraso inyectado en la sonda (A y B al mismo tiempo)

Tiempos de las transiciones del pod (`Ready` y `restartCount`), resolución de 1 s. Los instantes de inicio de los casos de 3 s y 8 s no se registraron bien (el archivo de registro se pisó), así que de esos dos casos solo valen las horas absolutas.

| Retraso | A (vieja): sale del Service | A: reinicio | B (nueva): sale del Service | B: reinicio |
|---|---|---|---|---|
| 1.5 s | +16 s | **sí, a +56 s** (liveness) | no | no |
| 3 s | 23:03:50 | **sí**, 23:04:44 | no (sin cambios) | no |
| 8 s | 23:05:55 | **sí**, 23:06:30 | 23:05:56 | no (110 s observados) |
| 12 s | (reinició otra vez, 23:08:54) | sí | +39 s | **sí, a +183 s** (liveness) |

- A repite el síntoma de prod: `Liveness probe failed: command timed out ... after 1s` y `Killing: failed liveness probe, will be restarted`.
- **Límite de B:** hasta ~5 s de retraso no pasa nada visible. Entre 5 y 10 s sale del Service (≈ 40 s) y **no se reinicia**. Si la sonda pasa de 10 s de forma sostenida, se reinicia a los ~3 min. Con 3 s de retraso medí solo "sin efecto"; no medí 4 s ni 5 s.

### 6.2 Estrés de CPU dentro del contenedor (3 bucles que consumen la cuota)

Latencia de la sonda de readiness, medida cada 5 s dentro del contenedor, con el comando exacto sin envoltura de retraso.

| Pod | Configuración | Con estrés | Periodos limitados | Resultado |
|---|---|---|---|---|
| A | wrapper, 500m | 574 a 3,206 ms (4 de 8 muestras > 1 s) | 913 de 1,610 (57 %) | sale del Service a +47 s, **reinicio a +55 s** |
| B | binario, 1000m | mediana 96, p90 318, máx 406 ms (n = 47) | 2,703 de 3,682 (73 %) | **sin eventos `Unhealthy`, sin reinicio** en 5 min |
| C | binario, **500m** | mediana ≈110, máx 706 ms (n = 24) | 1,255 de 1,335 (94 %) | **sin reinicio**, sin eventos tras el arranque |

Sin estrés: A 94 a 302 ms, B 19 a 108 ms, C 15 a 38 ms.

Qué demuestra: el cambio de binario y de timeout basta; el límite de CPU no es necesario. **Límites de la prueba:** C llegó a 706 ms, cerca del plazo viejo de 1 s, así que el timeout de 5 s sí aporta margen. El estrés es sintético (3 bucles de CPU puro, más duro que la carga real de Postgres, que usa ~70 a 90m). No reproduce el nodo contendido de las :00.

## 7. Corte real al aplicar el cambio

Postgres de laboratorio (StatefulSet con PVC, `pgbench -i -s 5`, base de **82 MB**) y un cliente en otro pod con `postgres.js`, `max: 10`, el mismo pool que `packages/db`. Cada 0.5 s hace `SELECT 1` y una "venta" (transacción con `INSERT`). Cada medición cambia la plantilla del StatefulSet, igual que lo haría `pulumi up`.

**Tamaño real de prod [V]:** base de datos 15 MB; el directorio del volumen ocupa 71 MB (volumen de 5 Gi). La recuperación tras un apagado ordenado no tiene que reproducir WAL. El laboratorio es más grande que prod.

### 7.1 Tabla

Ventana = desde el primer fallo hasta que la venta vuelve a funcionar, vista por el cliente. "Listo" = segundos entre crear el pod y que esté `Ready`.

| Caso | n | Ventana en que la venta falla (s) | Pod listo (s) |
|---|---|---|---|
| Config vieja (readiness 5 s, sin `startupProbe`) | 1 | 4.6 | 2 |
| Nueva, `startupProbe` cada 5 s | 5 | 4.9, 7.3, 7.1, 8.0, 13.0 (mediana 7.3) | 6 |
| Nueva, `startupProbe` cada 1 s (una con readiness cada 2 s) | 4 | 8.2, 7.9, 3.6, 3.5 (mediana 5.7) | 2 a 3 |
| `startupProbe` 1 s, con `pgbench` a 150 tps (cargas mayores que las de prod) | 2 | 2.0, 3.5 | 2 |
| Igual, con `preStop` de `CHECKPOINT` | 2 | 3.3, 4.0 | 2 a 3 |

- **Se recupera solo:** el cliente volvió en las 14 de 14 pruebas sin reiniciarlo. La ventana de `SELECT` y la de venta son la misma.
- **Microcortes:** en 7 de 14 pruebas hubo 1 o 2 fallos más de 0.1 a 0.4 s (`CONNECT_TIMEOUT`), unos 1 a 9 s después de recuperarse.
- **Apagado de Postgres:** de `received fast shutdown request` a `shut down` pasan ≈0.1 s en el laboratorio. En el incidente de prod fueron 1.3 s (20:01:18.669 a 20:01:19.945, con 9 clientes conectados). El checkpoint de apagado con carga escribió 3,840 a 4,527 buffers en 0.12 a 0.19 s.
- **Retraso del cliente:** a veces el cliente tarda 3 a 6 s más en volver cuando el pod ya está listo (reintentos de `postgres.js`). Esa variación explica el rango de 2 a 13 s.

### 7.2 Estimación para prod

**Corte esperado: 3 a 8 s, con un máximo observado de 13 s.** Por la incertidumbre del laboratorio (n pequeño, ambiente sin tráfico real, base más grande que la de prod), dejo 15 s como cota para decidir la ventana. **[N]** No lo medí en el Postgres real.

Lo que ve la gente en esos segundos: una venta (`POST`) que cae devuelve error y se reintenta. **Una venta con Point ya aprobada por la terminal no debe reintentarse como cobro nuevo**: por eso es obligatorio hacerlo con la caja de Xalli cerrada.

### 7.3 Reducir el corte

Medido sin efecto, no recomiendo agregarlo:

- `preStop` con `CHECKPOINT`: ventanas 3.3 y 4.0 s contra 2.0 y 3.5 s sin él (n = 2 cada una; es ruido). El checkpoint de apagado ya dura ≤ 0.2 s.
- `terminationGracePeriodSeconds` (30 s por omisión): el apagado tarda 0.1 a 1.3 s, así que no limita nada.
- `pg_ctl -m fast stop` manual: la imagen ya recibe `SIGINT` (apagado `fast`), lo muestran los logs.
- `preStop` con `sleep`: no ayuda con 1 réplica, porque el pod nuevo no puede arrancar hasta que el viejo termine.

Lo que sí redujo el corte: `startupProbe` con periodo de 1 s (pod listo en 2 a 3 s en vez de 6 s). Ya está en el cambio.

## 8. Los picos de las :00 y :30

### 8.1 Qué se midió

Se muestreó el nodo con `pidstat` a 1 s y la presión de CPU (`/proc/pressure/cpu`) en 4 ventanas de 75 s alrededor del cambio de minuto (solo lectura). Se perdieron las ventanas de las :30 y :40 de las 00:xx por un fallo mío del muestreador; la de las :30 (01:29:40) sí quedó.

| Marca (CET) | Contención de CPU (ms de espera por segundo, sumada entre CPU) | CPU de `k3s server` (kubelet) | Timeouts `ExecSync` en la ventana |
|---|---|---|---|
| 00:00 (medianoche) | de ~30 a 380 a 1,500 durante >15 s | 20 → 60 a 120 % | 4 |
| 01:00 | de ~30 a 300 a 1,500, sostenida los 55 s siguientes | 20 → 50 a 140 % | 3 |
| 01:10 | 70 → 270 durante ~20 s | 20 → 52 % durante 5 s | 0 |
| 01:30 | 84 → 350 a 500 durante ~35 s | 20 → 56 % | 1 |

El kubelet registra `Housekeeping took longer than expected` (1.26 a 1.42 s) en esos minutos (21:00:10, 23:00:12, 00:00:16). A la medianoche además corren `logrotate`/`gzip` y `landscape-sysinfo` (hasta 140 % de CPU); eso es propio de las 00:00.

### 8.2 Correlación con los crons del worker (4 días, 2,946 timeouts de `ExecSync`)

Promedio de timeouts por minuto de la hora (journal de k3s, 2026-12-16 a 2026-12-20). Línea base: mediana de 25.

| Minuto | Qué corre a esa hora | Promedio |
|---|---|---|
| :00 y :30 | `*/10` (demo-expire) **y** `*/15` (notices-tick) | **254** |
| :10, :20, :40, :50 | solo `*/10` | 113 |
| :15 y :45 | solo `*/15` | 80 |
| :05, :25, :35, :55 | ninguno de los dos | 59 |
| :07 | google-reconcile (`7 * * * *`) | 38 |
| :17 | `drop_caches` y `fstrim` del host | **261** |

La relación es escalonada: más crons a la vez, más timeouts. Los crons de `apps/api/src/worker.ts` corren en el worker de prod y en el de staging, así que en cada marca coinciden dos workers. **[V]** la correlación. **[N]** la causa: no probé que mover los crons mueva los picos, y no identifiqué un proceso que explique la contención de >60 s que sigue a las :00. Lo medido apunta a que la carga la pone el propio kubelet (k3s) y los `runc exec` de las sondas, no la app. Cerca del 45 % de los timeouts son de las sondas de Postgres de staging (1,316 de 2,946; Postgres de prod 891; Redis 634; el resto, pods del laboratorio).

**Contaminación de la medición:** durante las ventanas vi `psql -At` ejecutándose dentro del Postgres de prod/staging y conexiones al API de k3s desde la IP de la oficina. Son otras sesiones de agentes trabajando en la misma máquina. No puedo descartar que hayan sumado carga en esas ventanas; los 4 días del histograma no dependen de ellas.

### 8.3 Qué dejaría corriendo y el experimento que propongo (necesita staging)

1. **Registro:** no hace falta un registrador nuevo; el journal de k3s ya conserva los timeouts. Volver a ejecutar el histograma por minuto tras aplicar el cambio (comando: `journalctl -u k3s --since <fecha> | grep 'ExecSync.*DeadlineExceeded' | cut -c15-16 | sort | uniq -c`). Si se quiere por pod, el `containerID` está en cada línea.
2. **Experimento (pido autorización, no lo hice):** en staging, mover los crons fuera de las marcas con las variables `LOYALTY_NOTICES_CRON` y `LOYALTY_DEMO_EXPIRE_CRON` (por ejemplo `3-59/15 * * * *` y `2-59/10 * * * *`) y repetir el histograma 24 h. Predicción: bajan los timeouts de :00/:30/:x0 de los contenedores de staging. Si no bajan, la hipótesis de los crons queda descartada. Es reversible. Como prod seguiría igual, la medición por `containerID` separa los dos ambientes.
3. **Host (decisión tuya, no aplicado):** quitar `drop_caches` y `fstrim` de `/etc/cron.hourly` (los :17 son el pico más alto después de :00/:30). El disco ya se monta con `discard` y existe `fstrim.timer` semanal.

## 9. Riesgo de aplicar en producción

### 9.1 ¿Uno o dos releases?

Con la CPU fuera del cambio, **un solo `pulumi up` reinicia cada componente una vez** (Postgres una vez, Redis una vez). Separar en dos releases no reduce reinicios de Postgres (seguiría siendo una vez), solo añade una ventana. Separar tendría sentido solo si se quisiera tocar el límite de CPU, que ya no propongo.

**Recomendación:** un solo release con ambos StatefulSets, en este orden de confianza:
1. Staging primero (con autorización), observar 24 h.
2. Prod en ventana: Redis y Postgres juntos. Redis falla abierto y no afecta ventas, así que es el menor riesgo. Si se prefiere, `pulumi up --target` del StatefulSet de Redis primero y comprobar; Postgres después.

### 9.2 Chequeos antes de aplicar en prod

1. Respaldo `pg_dump -Fc` verificado con `pg_restore -l`, copia al VPS y `sha256sum -c`.
2. **La ruta existe en la imagen en ejecución** (lo comprobé en la imagen de prod hoy, pero vuelve a comprobarlo): `kubectl exec -n storehub-data-prod postgres-v2-0 -- /usr/lib/postgresql/17/bin/pg_isready -U postgres -d storehub` debe decir `accepting connections`. Si la ruta no existe, la `startupProbe` falla y Postgres no llega a estar listo.
3. `pulumi config get -s prod version` igual a la imagen en ejecución (hoy `v0.58.0`).
4. `pulumi preview -s prod --diff`: solo `postgres-v2` y `redis-v2`, 2 updates, sin cambio de CPU.
5. Sin trabajo importante en curso: la caja de Xalli cerrada, y sin jobs `active` largos de pg-boss (consulta de solo lectura sobre `pgboss.job` con `state = 'active'`).

### 9.3 Qué vigilar durante el reinicio

En otra terminal, durante el `pulumi up`:

- `kubectl get pod -n storehub-data-prod -w`: `postgres-v2-0` debe llegar a `1/1 Running` en unos 2 a 10 s tras crearse. **Si pasa de 1 minuto, algo falla.**
- `curl` al `/health` público cada 1 s (el corte de lectura debe durar ≤ 15 s).
- `kubectl logs -f` del worker de prod: `queue error` durante el corte y luego `google reconcile` normal.
- `kubectl get events -n storehub-data-prod -w`: no deben aparecer `Unhealthy` de `startupProbe` más de unos segundos.
- Después: 24 h sin crecer los eventos `Unhealthy` ni `restartCount`.

**Criterio de abortar:** Postgres no listo a los 2 minutos, o `Unhealthy` de `startupProbe` repetido. **Rollback:** `git revert` y `pulumi up -s prod` (otro reinicio de ~3 a 8 s). Como atajo, `kubectl rollout undo statefulset/postgres-v2 -n storehub-data-prod` restaura la revisión anterior de inmediato, y luego se reconcilia con Pulumi. **[N]** `rollout undo` no lo probé en el laboratorio. Los PVC no se tocan.

## 10. Recomendación final

1. Integrar el cambio actual de la rama (sin el aumento de CPU, con `startupProbe` de 1 s).
2. Aplicar en staging con autorización y medir el corte real y 24 h de eventos.
3. Aplicar en prod en un solo `pulumi up`, con la caja cerrada, tras los chequeos de 9.2 y con las señales de 9.3. Esperar un corte de 3 a 8 s (cota 15 s).
4. Después, y por separado: decidir sobre `drop_caches`/`fstrim` del host y el experimento de los crons en staging (8.3). Son los que atacan los picos de fondo.

## 11. Lo que no verifiqué

- El corte en el Postgres real de staging o prod, ni el comportamiento de `kubectl rollout undo`.
- Qué causa la contención de CPU sostenida a las :00. Solo hay correlación con los crons del worker y con las :17 del host.
- Una sonda `LOADING` real de Redis, y un Postgres colgado de verdad (usé retrasos inyectados).
- Retrasos de 4 s y 5 s en la sonda nueva.
- Navegador: el cambio no toca `apps/web`.
- Las ventanas de muestreo de las :30 y :40 de las 00:xx (la de las 01:30 sí).
