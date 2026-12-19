# Avisos programados de lealtad (worker) — diseño

Estado: **aprobado e implementado en staging** (2026-12-04). Fase 1: solo iPhone (ver "Android"). Cierra G8 (cumpleaños) y G9 (recordatorio de última visita) de
`analisis-loyalty-vs-woncards.md`, que hoy aparecen en el panel como "Aún no se envía", y deja la base para G12
(campañas programadas).

## Decisiones del dueño
1. Cola en **Postgres (pg-boss)**, sin Redis, detrás de una interfaz propia `JobQueue` para poder cambiarla.
2. **Hora de envío configurable por programa** (sección Notificaciones), por defecto **10:00**, en la zona horaria de la
   tienda (hoy `America/Mexico_City` para todas).
3. **Cumpleaños el mismo día.** Sin "N días antes" (no hay caso de uso).
4. **Cumpleaños sin año** (`birth_year_unknown`) también reciben el aviso: mes y día son reales.
5. **Solo tarjetas instaladas.** Las no instaladas se registran como "omitida: no instalada".
6. **Última visita:** un aviso por periodo de inactividad. Otro solo si el cliente vuelve y luego se ausenta de nuevo.
7. **Prioridad en el límite de Google** (3 avisos con notificación por tarjeta al día): cumpleaños primero. El mismo día
   del cumpleaños no se manda el de última visita.

## Piezas
- **Proceso `worker`**:
  - Misma imagen del API, otro punto de entrada (`apps/api/src/worker.ts`).
  - Deployment propio en Pulumi, 1 réplica, mismas variables y secretos, sin Service ni HPA.
  - Réplicas y nombre por config del stack (nada condicionado al nombre del stack).
- **Cola (pg-boss)**:
  - Su propio esquema en la misma base (`pgboss`).
  - Reintentos con espera creciente.
  - Trabajos que fallan de forma definitiva quedan registrados.
- **Tarea programada** `loyalty.notices.tick` cada 15 minutos. Por cada programa activo con algún aviso programado
  encendido:
  - Calcula la hora local de la tienda.
  - Si ya pasó la "hora de envío" y hoy no se ha corrido ese programa, encola un trabajo `loyalty.notice.send` por
    tarjeta elegible.
  - Si el worker estuvo caído, corre al volver (antes de medianoche local).
- **Elegibles por cumpleaños:**
  - tarjeta activa;
  - `birth_date` con mes y día de hoy (hora local; el 29 de febrero se manda el 28 en años no bisiestos);
  - aviso de cumpleaños encendido;
  - instalada.
- **Elegibles por última visita:**
  - tarjeta activa;
  - última visita (`last_scan_at`, o la fecha de alta si nunca vino): fecha local de la última visita + N días (`days`) <= fecha local de hoy (días de calendario en la zona de la tienda, no horas transcurridas; sale en el primer tick con hora local >= `sendHour`);
  - sin aviso de inactividad desde esa última visita;
  - instalada;
  - hoy no es su cumpleaños.
- **"Instalada":**
  - Apple: tiene al menos un registro en `apple_pass_registrations`.
  - Google: se activan los callbacks de la clase (guardó/borró) y se guarda el estado en la tarjeta. Mientras no
    exista, Google cuenta como no instalada (no se gasta cuota en objetos que nadie guardó).
- **Bitácora de avisos** `loyalty_notice_log` (migración nueva):
  - Columnas: tarjeta, tipo (`birthday` | `inactive`), periodo, estado (`sent` | `skipped_not_installed` | `failed`) y
    fecha.
  - Periodo: para cumpleaños, el año (`2027`); para inactividad, la fecha de la última visita.
  - **Llave única (tarjeta, tipo, periodo):** un reintento o un worker reiniciado nunca manda dos veces.
- **Entrega:**
  - Se reutiliza `sendCardUpdate` con el texto del aviso. Usa `renderNotification` con las variables `{nombre}`,
    `{negocio}`, `{faltan}`, `{premio}`.
  - Apple: el campo "Último aviso" (`changeMessage: '%@'`) con el mismo mecanismo de alternancia ya probado.
  - Google: `addMessage` con notificación.

## Android (fase 2)
Google sí avisa cuando alguien guarda o borra un pase de una clase (callbacks de la clase), pero cada aviso viene
firmado y hay que verificar la firma con las llaves públicas de Google; para Node no hay librería oficial. Hasta
implementarlo, las tarjetas de Google cuentan como no instaladas y se omiten (quedan en la bitácora). Fuente:
https://developers.google.com/wallet/retail/loyalty-cards/use-cases/use-callbacks-for-saves-and-deletions

## Implementación (fase 1)
- Revisión: `apps/api/src/lib/loyalty/scheduled-notices.ts` (`runNoticesTick`, `deliverNotice`); reglas puras en
  `scheduled-notices-logic.ts`. No se guarda "ya se corrió hoy": cada revisión busca a quién le toca y la llave única
  de `loyalty_notice_log` excluye a quien ya lo recibió en ese periodo (se pone al día sola tras una caída).
- Cola: `apps/api/src/lib/jobs/queue.ts` (interfaz `JobQueue`, implementación pg-boss 12). Proceso: `src/worker.ts`.
- Script manual: `src/scripts/notices-tick.ts` (una revisión y entrega directa; para e2e y operación).
- Hora de envío: `notifications.sendHour` del programa (0..23, 10 por defecto).
- Infra: Deployment `worker` (config `workerReplicas`, 1 por defecto). Compose: servicio `worker`.

## Panel
- En Notificaciones del programa:
  - "Hora de envío" (selector de hora).
  - Se quita la marca "Aún no se envía" de cumpleaños y última visita.
- Un resumen por aviso: enviados y omitidos (no instaladas) en los últimos 30 días, desde `loyalty_notice_log`.

## Pruebas
- **Unitarias:**
  - elegibilidad (cumpleaños, 29 de febrero, sin año, inactividad, reingreso);
  - hora local y "ya pasó la hora";
  - prioridad cumpleaños > inactividad;
  - idempotencia de la bitácora.
- **E2E en Compose:**
  - un servicio `worker` en `docker-compose.yml`;
  - una forma de disparar el tick sin esperar (variable de entorno o comando de prueba);
  - casos: tarjetas con y sin registro de Apple, cumpleaños hoy, inactiva hace N días;
  - verificar la bitácora y que una segunda corrida no duplica.

## Fuera de alcance (siguiente lote)
- G12 campañas programadas: agendar y cancelar usando la misma cola.
- Pasar a la cola las campañas inmediatas y la re-emisión de tarjetas (fase 2 del diseño de worker).

## Riesgos
- **Notificaciones a clientes reales.** Antes de prod: probar en staging con tarjetas de prueba, y encender por
  programa (los avisos vienen apagados por defecto).
- **Zona horaria por tienda:** hoy es una sola (`BUSINESS_TIMEZONE`). Si llega una tienda de otra zona, se agrega el
  campo a la tienda.
