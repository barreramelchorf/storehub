# Campañas programadas (Lealtad)

Solo Lealtad: nada de esto depende del POS. Código: `packages/schemas/src/loyalty-campaigns.ts` (reglas puras),
`apps/api/src/lib/loyalty/scheduled-campaigns.ts` (tick del worker y ayudas de la API),
`apps/api/src/routes/loyalty-admin.ts` (crear, editar, cancelar), `apps/web/.../loyalty/CampaignsUi.tsx` (pantalla).

## Qué hace
En Lealtad › Campañas el dueño elige "Enviar ahora" (igual que antes) o "Programar" con fecha y hora de la tienda.
Las programadas aparecen en "Programadas" con su fecha, y se pueden **editar** (mensaje, fecha; la API acepta también
`expiresAt`) o **cancelar** mientras sigan en estado `scheduled`. El historial muestra las canceladas con su motivo.

## Mecanismo: la base de datos es el calendario, un tick cada minuto
Fila en `loyalty_campaigns` con `status = 'scheduled'` y `scheduled_at` (UTC). El worker corre `loyalty-campaigns-tick`
(cron `* * * * *`, `LOYALTY_CAMPAIGNS_CRON`) que:
1. Cancela las vencidas que no deben salir (motivos abajo).
2. Reclama las que ya tocan: un `UPDATE ... scheduled -> pending` con `for update skip locked`.
3. Encola el trabajo normal `loyalty-campaign-send` con **el id de la campaña como id del trabajo** (encolar dos veces crea uno).
4. Re-encola las `pending` con `claimed_at` de hace más de 5 min (el proceso murió entre reclamar y encolar).

Alternativa descartada, `startAfter` de pg-boss: editar o cancelar obligaría a encontrar y borrar el trabajo en cola, y
fila y trabajo podrían discrepar si falla una edición. Con el tick, editar y cancelar son un `UPDATE ... where status = 'scheduled'`.

**Una sola vez.** Reclamar, editar y cancelar usan el mismo guard (`status = 'scheduled'`): para una campaña gana exactamente
uno. Más el id único del trabajo, y `processCampaign` sigue siendo reanudable por cursor y ahora ignora `scheduled` y `cancelled`.
La hora de salida tiene precisión de 0 a ~2 min (tick por minuto + arranque del trabajo).

## Casos límite y decisiones
| Caso | Decisión |
|---|---|
| Zona horaria | El dueño escribe fecha y hora de la tienda (`NEXT_PUBLIC_TIMEZONE` en web, `BUSINESS_TIMEZONE` en API). Se convierte con `Intl` (`zonedWallClockToUtc`), nunca restando horas; se guarda UTC. Una hora que no existe (cambio de horario) es inválida; una que se repite toma la primera. |
| Pasado / muy cercano | Mínimo 5 minutos desde ahora (también al cambiar la fecha en una edición). Editar solo el texto minutos antes del envío está permitido. |
| Lejos | Máximo 90 días. |
| Horario | Decisión de Fernando: se puede programar a cualquier hora del día, sin ventana. Se quedan el mínimo de 5 minutos y el máximo de 90 días. |
| Worker caído o despliegue a la hora | El tick es de base de datos: al volver, envía tarde. Hasta 2 h de retraso (`CAMPAIGN_MAX_LATE_MINUTES`). Después se cancela con motivo `late` ("No se envió a tiempo"): una oferta de "hoy" ya no sirve. Nunca dos veces (guards de arriba). |
| Audiencia | Se calcula al enviar (`processCampaign`). El panel dice "Hoy llegaría a N de M tarjetas… El número final se calcula al enviar." `target_count` guardado al programar es solo una vista previa. |
| Dos ofertas del mismo programa | **Impedir**: menos de 60 min entre dos (programadas, en cola, enviándose o ya enviadas) devuelve 409 con la hora de la otra. Se serializa con un `pg_advisory_xact_lock` por programa. "Enviar ahora" se rechaza si hay una programada en la próxima hora; dos "ahora" seguidos siguen permitidos (como antes). Si por una caída quedan dos vencidas a la vez, solo sale la más nueva; la otra se cancela con motivo `superseded`. |
| Programa desactivado | No se puede programar. Si se desactiva antes de la hora: cancelada, motivo `program_inactive`. |
| Tienda pierde Lealtad o es la demo | Cancelada al llegar su hora, motivo `loyalty_off` (la demo además ya responde 404 en la API). |
| Vence antes de enviar | `expiresAt` debe ser posterior a la hora de envío. Si ya venció al llegar la hora: cancelada, motivo `expired`. |
| Permisos | Solo `loyalty.manage` (crear, listar, editar, cancelar). El cajero recibe 403 y no ve la pestaña. Otra tienda recibe 404. |
| Auditoría | `loyalty_campaign_scheduled`, `loyalty_campaign_updated` (campos cambiados, fecha nueva y anterior), `loyalty_campaign_cancelled`. |
| Ya empezó | Editar o cancelar devuelve 409: "Esta campaña ya empezó a enviarse; no se puede editar/cancelar." (o "ya fue cancelada"). |

## Migración 0047 (aditiva, escalonada)
`ALTER TYPE loyalty_campaign_status ADD VALUE 'scheduled', 'cancelled'` y columnas nulas `scheduled_at, claimed_at,
cancelled_at, cancelled_by, cancel_reason`, más índice `(status, scheduled_at)`. No usa los valores nuevos en el mismo archivo
(un valor de enum agregado en una transacción no se puede usar hasta confirmar), por eso el índice no es parcial.
Pod viejo + nuevo a la vez: el viejo nunca crea ni envía una programada; solo vería el estado como texto. Un worker viejo
no conoce la cola nueva. Las 3 campañas de producción siguen `sent`. Escrita a mano (AGENTS.md regla 4), no con `drizzle-kit generate`.

## Pruebas
- Unitarias: `apps/api/src/__tests__/scheduled-campaigns-logic.test.ts` (zona, DST, límites, separación, retraso, estados).
- e2e en Docker con el worker real: `apps/api/e2e/loyalty-scheduled-campaigns.e2e.test.ts` (17 casos). El tiempo "pasa" moviendo
  `scheduled_at` al pasado en la base (la API valida con el reloj real).
- Navegador (imagen de producción, 1280 y 390 px): `scripts/browser-loyalty-scheduled-campaigns.mjs`.

## No verificado
- Apple Wallet / Google Wallet reales (el límite diario de avisos de Google y la notificación de iOS). Local no hay Google configurado.
- Reinicio del worker justo a mitad de un lote: el e2e reinicia el worker durante el envío pero con 12 tarjetas y el ritmo por defecto
  el envío puede terminar antes; la reanudación por cursor está probada por separado (`loyalty-campaigns.e2e.test.ts`) y la
  recuperación "reclamada sin encolar" tiene su propio caso.
- Horario de verano: probado en pruebas unitarias con `America/New_York`; México no lo usa hoy.
- Producción real: no se tocó.

## Decisiones de Fernando
1. Horario abierto: cualquier hora del día (se quitó la ventana de 8:00 a 21:59).
2. Tolerancia de 2 h si el worker estuvo caído.
3. Separación de 1 h entre ofertas del mismo programa.
4. Vigencia: no se construye la limpieza automática de la oferta al vencer. `expiresAt` no quita la oferta de las tarjetas
   (ya era así) y la pantalla no ofrece ese campo. Quien escribe el mensaje es responsable de poner la fecha en el texto.
