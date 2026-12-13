# Spec — Apertura y Cierre de Caja (Cash Sessions)

## Objetivo
Permitir que un local lleve el control del efectivo físico: con cuánto se abrió la caja,
cuánto entró por ventas en efectivo durante el día, y cuánto debería haber al cierre, de
modo que el conteo físico cuadre contra lo que el sistema espera. Alinea el dinero real
con el registrado y detecta faltantes/sobrantes.

Basado en el modelo estándar de la industria (Square, Final POS): sesión de caja con
float inicial, reconciliación al cierre, y conteo a ciegas (blind count).

---

## Decisiones de negocio (confirmadas)
1. **Permiso**: cualquiera con `sales.create` puede abrir y cerrar la caja (cajeros,
   gerentes, admins). No se crea permiso nuevo.
2. **Blind count**: al cerrar, el usuario cuenta el efectivo físico SIN ver el esperado;
   el sistema revela la diferencia (over/under) después de registrar el conteo.
3. **Movimientos intermedios** (paid-in/paid-out, retiros a caja fuerte) → **Fase 2**.
4. **Float de apertura**: híbrido — el sistema sugiere el `closingCount` del cierre
   anterior, pero es **editable** (ej. un gerente retiró efectivo y dejó otra cantidad).
   El registro de retiros de efectivo por gerentes/admins → **Fase 2**.
5. **Una sola apertura al día** (no multiturno por ahora).

---

## Reglas de concurrencia (crítico, multi-usuario)
- Solo puede existir **UNA sesión abierta a la vez** por tenant. Validación en backend:
  intentar abrir con una ya abierta → error 409.
- La apertura la hace **un** usuario; cualquier cajero puede vender durante esa sesión.
- El cierre lo hace un usuario (no necesariamente el que abrió).
- "Una sola apertura al día": no se puede abrir una segunda sesión el mismo día de negocio
  (zona horaria del negocio) una vez cerrada la del día. (Confirmar si se permite reabrir
  en caso de cierre accidental — ver Preguntas abiertas.)

---

## Modelo de datos (Fase 1)

### Tabla `cash_sessions`
| Columna | Tipo | Notas |
|---------|------|-------|
| `id` | uuid PK | |
| `tenantId` | uuid FK tenants | |
| `status` | enum `open`/`closed` | |
| `openedBy` | uuid FK users | quién abrió |
| `openedAt` | timestamp | |
| `openingFloat` | numeric(10,2) | fondo inicial declarado |
| `closedBy` | uuid FK users (nullable) | quién cerró |
| `closedAt` | timestamp (nullable) | |
| `closingCount` | numeric(10,2) (nullable) | efectivo físico contado (blind) |
| `expectedCash` | numeric(10,2) (nullable) | calculado al cierre |
| `difference` | numeric(10,2) (nullable) | closingCount − expectedCash (over/under) |
| `cashSales` | numeric(10,2) (nullable) | snapshot al cierre (informativo) |
| `cardSales` | numeric(10,2) (nullable) | snapshot (informativo) |
| `transferSales` | numeric(10,2) (nullable) | snapshot (informativo) |
| `otherSales` | numeric(10,2) (nullable) | snapshot (informativo) |
| `businessDate` | date | día de negocio (tz) para el constraint "1 por día" |
| `lateClose` | boolean default false | true si se cerró después de su día de negocio |

Índices: `(tenantId, status)`, `(tenantId, businessDate)`.

### Tabla `sales` (modificación)
- Agregar `cashSessionId` uuid nullable FK → `cash_sessions.id`. Las ventas nuevas (con
  módulo activo) lo setean a la sesión abierta. Históricas = NULL. Sin backfill.

### Config del tenant
- `config.modules.cashSessions` (bool) — "Pedir apertura y cierre de caja diario".
  Toggle en Configuración → Módulos. Default: `false` (no rompe tenants actuales).

---

## Cálculo del esperado (al cierre)
```
expectedCash = openingFloat
             + (ventas aprobadas en EFECTIVO de la sesión)
             - (devoluciones/cancelaciones en efectivo de la sesión)
difference   = closingCount - expectedCash   // + sobrante, - faltante
```
- Solo cuenta **efectivo**. Tarjeta/transferencia se muestran como informativos pero no
  entran en el esperado (no están físicamente en la caja).
- "Ventas de la sesión" = ventas aprobadas con `saleDate`/`createdAt` dentro de la ventana
  de la sesión (desde `openedAt` hasta el cierre). **Decisión a confirmar**: ¿atar las
  ventas a la sesión por `cashSessionId` (robusto) o por rango de tiempo (simple)? Ver
  Preguntas abiertas.

---

## Endpoints (Fase 1)
- `GET /api/admin/cash-session/current` — sesión abierta actual (o null). Público para
  usuarios con `sales.create`. El POS lo usa para el gate.
- `POST /api/admin/cash-session/open` — body `{ openingFloat }`. Valida que no haya otra
  abierta (409) y que no se haya abierto ya ese día. `sales.create`.
- `POST /api/admin/cash-session/close` — body `{ closingCount }`. Calcula expected +
  difference, snapshot de ventas por método, marca `closed`. Devuelve el reporte (incluida
  la diferencia — aquí se revela, blind). `sales.create`.
- `GET /api/admin/cash-session/:id` — reporte de una sesión (para historial). 
- (Opcional) `GET /api/admin/cash-sessions` — listado/historial.

---

## Gate de ventas (Fase 1)
- Si `config.modules.cashSessions === true` y NO hay sesión abierta → el POS **bloquea el
  cobro** (botones Cobrar/Terminal deshabilitados) y muestra un aviso "Abre la caja para
  comenzar a vender" con un botón para abrir.
- El backend también valida en `POST /api/admin/sales`: si el módulo está activo y no hay
  sesión abierta → rechaza (defensa real, no solo UI).
- Si el módulo está desactivado, todo funciona como hoy (sin gate).

---

## UI (Fase 1)
- **Apertura**: modal al entrar al POS (o botón) — campo `openingFloat` prellenado con el
  cierre anterior (editable). Confirmar → sesión abierta.
- **Cierre**: botón "Cerrar caja" en el POS. Modal con conteo a ciegas: el usuario ingresa
  `closingCount` SIN ver el esperado. Al confirmar, se muestra el reporte: float, ventas
  por método, esperado, contado, y diferencia (sobrante/faltante resaltado).
- **Reporte/historial**: ver sesiones pasadas (quién abrió/cerró, montos, diferencia).
  Posiblemente en Analytics o una sección nueva "Caja".

---

## Fase 2 (futura, documentada aquí para no perder contexto)
- **Movimientos intermedios de efectivo**, **retiros de efectivo con trazabilidad** → ver "Fase 2A" abajo
  (propuesta 2026-12-08, pendiente de confirmación del dueño).
- **Multiturno**: varias sesiones por día.
- **Caja principal / comandas compartidas** (feature separada, ver TECH_DEBT): si se
  implementa, revisar interacción con las sesiones de caja.

---

## Fase 2A — Entradas y salidas de efectivo (APROBADA 2026-12-08)

Producto: **POS** (no necesita Lealtad; no toca la integración POS+Lealtad). Rama `feat/cash-movements`.
Decisiones del dueño (2026-12-08): ver la tarea. Aquí está el diseño y los casos especiales para confirmar.

### Problema
`expectedCash = fondo + ventas en efectivo`. Los gastos del día (insumos, pago a personal, agua) salen de la caja
sin registro y el cierre los marca como faltante.

### Reglas
- Solo se registra en la sesión **abierta**, con el módulo `cashSessions` activo. Solo efectivo.
- Salida: Insumos (`supplies`), Pago a personal (`staff_pay`), Servicios (`services`), Retiro de efectivo
  (`cash_withdrawal`), Otro (`other`). Entrada: Fondo adicional (`extra_float`), Otro (`other`).
- Monto en **centavos enteros**, motivo obligatorio (texto, 3 a 200 caracteres, sin espacios sobrantes), quién y cuándo.
- Registrar: `sales.create` (igual que abrir/cerrar). Anular y ver el listado general: `cash.view`.
- Nunca se edita ni se borra. Anular = marcar con motivo. Corregir = anular + registrar otro.
- Los movimientos NO son ventas: no entran a analytics, dashboard ni reportes de ventas (hoy nada de eso lee
  `cash_sessions`; se verifica con grep antes de entregar).
- El usuario del movimiento es siempre quien tiene la sesión iniciada. El selector "cajero en turno" del POS
  (`onBehalfOfUserId`) no aplica a movimientos.

### Cálculo del esperado (una sola función)
```
expectedCash = openingFloat + ventas en efectivo (aprobadas de la sesión) + entradas activas - salidas activas
```
"Activa" = `voided_at IS NULL`. `computeSessionTotals` (routes/cash-sessions.ts) se amplía para devolver también
`movementsInCents` y `movementsOutCents`, y se agrega UNA función pura `expectedCashFrom(openingFloat, cashSales,
inCents, outCents)` que usan: el cierre, el aviso de "salida mayor al esperado" y el reporte. No se duplica el cálculo.
Las ventas siguen en dólares (`numeric(10,2)`); los movimientos van en centavos como pidió el dueño. La conversión
(centavos → dólares con `round2`) vive solo dentro de `expectedCashFrom`.

### Modelo de datos (migración 0045, a mano, idempotente, tabla nueva)
Tabla `cash_movements`:
| Columna | Tipo | Notas |
|---|---|---|
| `id` | uuid PK default gen_random_uuid() | |
| `tenant_id` | uuid NOT NULL → tenants ON DELETE CASCADE | |
| `cash_session_id` | uuid NOT NULL → cash_sessions (sin cascade: NO ACTION) | |
| `direction` | text NOT NULL CHECK in ('in','out') | |
| `category` | text NOT NULL | validada en la API por dirección (agregar categorías no exige migración) |
| `amount_cents` | integer NOT NULL CHECK (amount_cents > 0 AND amount_cents <= 10000000) | tope $100,000 por movimiento |
| `reason` | text NOT NULL CHECK (char_length(btrim(reason)) >= 3) | |
| `created_by` | uuid NOT NULL → users | |
| `created_at` | timestamp NOT NULL default now() | |
| `client_request_id` | uuid | |
| `voided_at` / `voided_by` / `void_reason` | timestamp / uuid → users / text | los tres nulos o los tres con valor (CHECK) |

Índices: único `(tenant_id, client_request_id) WHERE client_request_id IS NOT NULL` (igual que `sales`),
`(tenant_id, cash_session_id)`, `(tenant_id, created_at)`.
Migración: solo `CREATE TABLE/INDEX IF NOT EXISTS`. No agrega constraints a tablas existentes, así que no hace falta
query de verificación contra producción. `when` mayor que el de 0044 (1796510000000). Se registra a mano en `_journal.json`.
Drizzle: `cashMovements` en `packages/db/src/schema.ts`.

### Endpoints
| Endpoint | Permiso | Qué hace |
|---|---|---|
| `POST /api/admin/cash-movements` | `sales.create` | Registra. Body `{ requestId (uuid), direction, category, amountCents (int), reason, confirmExceeds? }`. 201 con el movimiento; 200 con `duplicate: true` si el `requestId` ya existe. |
| `GET /api/admin/cash-session/current/movements` | `sales.create` | Movimientos de la sesión abierta (para que el cajero vea lo que ya registró y no lo repita). Sin esperado ni totales de caja. |
| `POST /api/admin/cash-movements/:id/void` | `cash.view` | Body `{ reason }`. Anula. |
| `GET /api/admin/cash-movements` | `cash.view` | Listado con filtros `from`, `to` (día de negocio, zona `BUSINESS_TIMEZONE`), `direction`, `category`, `userId`, `sessionId`, `status` (`all`/`active`/`voided`, default `all`), `page`, `pageSize` (máx 100). Devuelve `items` (con nombre de quien registró y de quien anuló) y `totals` calculados sobre TODO el filtro, no solo la página: por categoría (`direction`, `category`, `count`, `totalCents`), `inCents`, `outCents`, `netCents`, `voidedCount`. Los anulados se listan pero no suman. |
| `POST /api/admin/cash-session/close` (existente) | `sales.create` | Usa el cálculo nuevo. La respuesta agrega `movements: { inCents, outCents, items }`. |
| `GET /api/admin/cash-sessions` (existente) | `cash.view` | Cada sesión agrega `movements: { inCents, outCents, count }` (una sola consulta agrupada para la página). El detalle de una sesión usa `GET /api/admin/cash-movements?sessionId=`. |

Todas las consultas filtran por `tenant_id` del token. `sessionId`, `userId` y `:id` de otra tienda dan lista vacía / 404.

Códigos de error (mensajes en español, para cajero):
| Caso | HTTP | `code` |
|---|---|---|
| Módulo `cashSessions` apagado | 409 | `CASH_SESSIONS_DISABLED` |
| Sin sesión abierta (o ya cerrada) | 409 | `CASH_SESSION_REQUIRED` (el mismo que usan las ventas) |
| Datos inválidos (monto, categoría que no corresponde a la dirección, motivo vacío) | 400 | `INVALID_MOVEMENT` |
| Salida mayor al esperado, sin `confirmExceeds` | 409 | `CASH_MOVEMENT_EXCEEDS_EXPECTED` |
| Anular un movimiento ya anulado | 409 | `ALREADY_VOIDED` |
| Anular en una sesión cerrada | 409 | `CASH_SESSION_CLOSED` |
| Movimiento inexistente o de otra tienda | 404 | |

### Concurrencia (registrar vs. cerrar)
Registrar y cerrar hacen `SELECT ... FOR UPDATE` sobre la fila de la sesión dentro de una transacción. Así un
movimiento no puede entrar entre el cálculo del esperado y el cierre, ni después de cerrar. Esto cambia el cierre actual
(hoy sin transacción); el resultado es el mismo salvo que ahora espera si hay un registro en curso.
El aviso "salida mayor al esperado" se calcula dentro de esa misma transacción.

### Pantallas
1. **POS** (`pos/page.tsx`): con caja abierta, botón **"Entrada / salida de efectivo"** junto al chip "🧰 Caja"
   (en celular, fila propia de ancho completo para no empujar el título). Alto mínimo 44 px (el pedido es 40 px o más),
   también las opciones y botones del formulario. Formulario dentro de `ConfirmDialog`: Entrada/Salida, categoría,
   monto en pesos (se convierte a centavos con una función que NO usa flotantes: acepta `12`, `12.5`, `12.50`; rechaza
   `12.345`, `0`, negativos, vacío), motivo. Debajo, los movimientos ya registrados en esta caja.
2. **Caja → Movimientos** (`cash/movements/page.tsx`): pestañas "Sesiones | Movimientos" dentro de Caja (sigue siendo
   un solo ítem del menú con `cash.view`; un cajero no lo ve ni entra por URL, y la API responde 403). Filtros,
   tabla (tarjetas en celular), totales por categoría y del periodo, anulados tachados con la etiqueta "Anulado", motivo
   de anulación y quién anuló. Botón "Anular" (solo si la sesión sigue abierta) → `ConfirmDialog` con motivo obligatorio.
3. **Caja → Sesiones** (`cash/page.tsx`): columnas/líneas "Entradas" y "Salidas"; al tocar una sesión se ven sus movimientos.
4. **Resumen del cierre** (modal del POS tras cerrar): fondo, ventas por método, entradas, salidas, esperado, contado,
   diferencia, y la lista de movimientos (anulados marcados, no suman).
5. **Auditoría**: se agregan `cash_movement_created` y `cash_movement_voided` a la lista de filtros.

### Auditoría
Una fila en `audit_log` por registro (`cash_movement_created`) y por anulación (`cash_movement_voided`),
`entityType: 'cash_movement'`, `entityId` = id del movimiento, en la misma transacción que el cambio. Payload:
`{ sessionId, direction, category, amountCents, reason, requestId }` y para anular `{ ..., voidReason }`.
Los motivos son texto libre del cajero; la UI avisa que no escriba datos personales de clientes.

### Casos especiales (cada uno con prueba)
| # | Caso | Qué pasa | Prueba |
|---|---|---|---|
| 1 | Sesión cerrada | 409 `CASH_SESSION_REQUIRED`; no se escribe nada | e2e |
| 2 | Módulo `cashSessions` apagado (aunque quede una sesión abierta) | 409 `CASH_SESSIONS_DISABLED` | e2e |
| 3 | Salida mayor al efectivo esperado en ese momento | 409 `CASH_MOVEMENT_EXCEEDS_EXPECTED`; la UI muestra aviso y, si el usuario confirma, reenvía con `confirmExceeds: true` y el mismo `requestId`. No bloquea. **No se revela el esperado** (conteo a ciegas): el aviso no lleva cifras. Entradas nunca avisan. Se compara `amount > esperado` (igual no avisa). | unit + e2e + navegador |
| 4 | Doble toque / reintento | Mismo `requestId` → un solo movimiento; la segunda respuesta es 200 `duplicate: true` con el primero (aunque cambien monto o motivo, igual que en ventas). Dos peticiones simultáneas: el bloqueo de sesión las serializa y el índice único es la red de seguridad (23505 → se devuelve el primero). El botón se deshabilita mientras envía y el `requestId` se genera al abrir el formulario, no al tocar. | e2e (paralelo) |
| 5 | Anular dos veces | `UPDATE ... WHERE voided_at IS NULL`; la segunda da 409 `ALREADY_VOIDED`, una sola fila de auditoría | e2e |
| 6 | Anular movimiento de otra tienda / listar con `sessionId` de otra | 404 / lista vacía; ninguna consulta sin `tenant_id` | e2e con dos tiendas |
| 7 | Cierre con movimientos anulados | No cuentan en el esperado; aparecen marcados en el resumen | unit + e2e |
| 8 | Reabrir y volver a cerrar | Reabrir no toca `cash_movements`; los movimientos siguen; el nuevo cierre recalcula con ellos; se puede registrar/anular mientras está reabierta | e2e |
| 9 | Anular en sesión cerrada | 409 `CASH_SESSION_CLOSED` (cambiaría un cierre ya hecho). Para corregir: reabrir, anular, cerrar. Así los totales de una sesión cerrada no cambian. | e2e |
| 10 | Monto con más de 2 decimales, 0, negativo, gigante, no entero, texto, `NaN` | API: `amountCents` debe ser entero entre 1 y 10,000,000, si no 400 `INVALID_MOVEMENT`. UI: no deja enviar `12.345`, `0`, `-5`, ni más de $100,000. | unit (web y api) + e2e |
| 11 | Categoría que no va con la dirección (entrada "Insumos"), motivo vacío o solo espacios, motivo > 200 | 400 | unit + e2e |
| 12 | Cajero intenta anular o listar | 403 (`requirePermission('cash.view')`) | e2e |
| 13 | Almacenista (sin `sales.create`) intenta registrar | 403 | e2e |
| 14 | **Despliegue gradual** | Ver abajo | unit de la detección |
| 16 | Sondeo del esperado por bisección | 429 al 11 por minuto por usuario; una fila de auditoría `cash_movement_exceeds_probe` por sesión y usuario desde la 3a respuesta 409 | unit + e2e (`cash-movements-rate`) |
| 17 | Filtro de fechas con día imposible (`2026-02-31`) | 400 (`isCalendarYmd`), no 500 | unit + e2e |
| 15 | Venta cancelada/eliminada después de registrar movimientos | Sin relación: el esperado ya excluye ventas no aprobadas | cubierto por la función |

#### Caso 16: sondeo del esperado por bisección (revisión de Kiro, 2026-12-08)
El aviso "salida mayor al esperado" responde 409 sin cifras, pero 409 contra 201 sigue siendo un bit por petición: un cajero
podría acotar el esperado (y así hacer trampa en el conteo a ciegas) probando montos. Medidas:
- **Límite de 10 registros por minuto por usuario** en `POST /api/admin/cash-movements` (llave tienda:usuario, plugin
  `@fastify/rate-limit` por ruta como el login; `CASH_MOVEMENT_LIMIT` en `lib/rate-limits.ts`). El 11 recibe 429 en español.
  El contador es por réplica de la API (igual que el del login). `CASH_MOVEMENT_USER_MAX` lo sube solo en Compose local.
- **Auditoría**: a la 3a respuesta `CASH_MOVEMENT_EXCEEDS_EXPECTED` de un usuario en la misma sesión se escribe UNA fila
  `cash_movement_exceeds_probe` (entidad = la sesión; payload con sesión, usuario y conteo), nunca una por intento. Contador en
  Redis (compartido entre pods; `lib/cash-movements.ts`); si Redis no está, se omite y se registra en el log (falla abierta). La
  fila se revisa antes de insertar, así que sigue siendo una aunque se pierda el contador. Confirmar con `confirmExceeds` no cuenta.
- **Riesgo residual**: con 10 por minuto un cajero decidido aún puede acotar el esperado con unas decenas de intentos repartidos
  en el turno (la bisección de un rango de $100,000 a centavos necesita unos 24 intentos, 3 minutos), y el límite no lo impide, solo lo frena;
  lo que lo delata es la fila de auditoría (3 respuestas) y el conteo de 409 que se ve en el log. Con la fila en Auditoría, un gerente
  puede revisar el cierre de esa sesión. Las dos medidas no eliminan el oráculo; si hiciera falta cerrarlo del todo, la opción es
  quitar el aviso del servidor y dejarlo solo como confirmación en la pantalla (sin 409), a costa de perder el aviso en llamadas directas a la API.
- Otro límite conocido: el contador del límite es por réplica; con varias réplicas el tope efectivo es 10 × réplicas por minuto.

#### Caso 14: pod viejo cerrando con movimientos de un pod nuevo
La migración corre antes de que arranquen los pods nuevos (Job `db-migrate`), así que la tabla existe para ambas versiones.
Durante el despliegue progresivo (minutos) pueden convivir:
- Pod **viejo** recibe un registro: no tiene la ruta → 404. No se pierde nada, no se guarda nada; la UI nueva muestra
  "No se pudo registrar, intenta de nuevo". El web viejo no tiene el botón.
- Movimiento registrado en pod **nuevo** y cierre atendido por pod **viejo**: el viejo calcula
  `esperado = fondo + ventas` sin movimientos y guarda ese `expectedCash`/`difference`. El cierre queda con la diferencia
  equivocada (igual al neto de movimientos). No hay pérdida de datos: los movimientos están en la tabla.
- Qué se hace: (a) la detección: al leer una sesión cerrada, si el neto de movimientos activos ≠ 0 y
  `expectedCash == openingFloat + cashSales` (movimientos ignorados), la API marca `closedWithoutMovements: true` y
  devuelve `expectedCashWithMovements` y `differenceWithMovements`; la pantalla de Caja muestra "Cerrada con versión
  anterior: el esperado no incluía movimientos" con los valores corregidos. No se reescribe el dato guardado.
  (b) Recomendación operativa: desplegar con la caja cerrada o fuera de horario; la ventana es de minutos y solo falla si
  alguien registra un movimiento y cierra en esos minutos. No hace falta nada en infra ni en el Job.
- Web nuevo contra API vieja y al revés: ambos fallan con 404/campos ausentes sin romper el POS (los campos nuevos
  del cierre son aditivos y el web los trata como opcionales).

### Qué se reutiliza y qué no
Se reutiliza: `computeSessionTotals` (ampliado, no copiado), `requirePermission` (`sales.create`, `cash.view`),
`authenticate`, el patrón `clientRequestId` + índice único parcial de `sales`, `auditLog`, `round2`, `businessDate` y
`BUSINESS_TIMEZONE`, `useConfirmDialog`/`ConfirmDialog` (se le agrega `children` y `confirmDisabled` opcionales, sin
cambiar a quienes ya lo usan), `formatMoney` de `@storehub/schemas/money` (ya recibe centavos; mejor que `formatCurrency`, que recibe dólares), el helper de permisos del token y
los estilos de las pantallas de Caja.
No se reutiliza:
- **Tabla `audit_log` como almacén de movimientos**: no se puede consultar/filtrar/sumar bien ni anular; solo guarda la traza.
- **Formato de dinero local de `cash/page.tsx`** (`fmt` con `toLocaleString`): es una función interna de esa página; las
  pantallas nuevas usan `formatCurrency`. No se unifica ahora (sería un refactor fuera de alcance).
- **Columnas `numeric(10,2)` en dólares**: el dueño pidió centavos; se usa `integer` y se convierte en un solo lugar.
- **Ruta `/api/admin/sales`**: no se mezcla; los movimientos no son ventas.
- Los modales de abrir/cerrar caja del POS son JSX propio de esa página; el formulario nuevo va en `ConfirmDialog`
  (no se copia ese JSX).

### Implementación (2026-12-08, rama `feat/cash-movements`)
- Reglas compartidas API/web en `packages/schemas/src/cash-movements.ts` (sin Zod; subruta `@storehub/schemas/cash-movements`):
  categorías, tope, `checkMovement`, `parsePesosToCents`, `expectedCashFrom`, `exitExceedsExpected`, `closedWithoutMovements`.
- API: `routes/cash-movements.ts` y `lib/cash-movements.ts` (consulta con nombres); `routes/cash-sessions.ts` usa `expectedCashFrom`
  y bloquea la fila de la sesión al cerrar. El listado agrega `users` (quienes han registrado movimientos) para el filtro "Usuario",
  porque el gerente no tiene `users.manage`. Cada movimiento trae `sessionStatus` (el botón Anular solo sale con la caja abierta).
- Web: `pos/CashMovementDialog.tsx`, `cash/movements/page.tsx`, `cash/CashTabs.tsx`, `cash/MovementRows.tsx`; `ConfirmDialog` ganó `children` y
  `confirmDisabled` (opcionales).

### Pruebas planeadas
- Unitarias API (`__tests__/cash-movements.test.ts`): `expectedCashFrom`, esquema zod (montos, categorías, motivo),
  detección de cierre con versión anterior, regla del aviso. Se prueban las funciones reales exportadas, no réplicas.
- Unitarias web: parser de pesos → centavos (sin flotantes).
- e2e en Compose (`apps/api/e2e/cash-movements.e2e.test.ts`, `pnpm e2e`): casos 1 a 13 con dos tiendas y datos `@loyalty-test.invalid`.
- Navegador con imagen de producción (`scripts/browser-cash-movements.mjs`; `apps/web/e2e-browser` aún no existe):
  cajero en celular registra una salida (con el aviso de salida mayor), gerente la ve y la anula, el cierre cuadra,
  el cajero no ve "Caja → Movimientos"; más: iniciar sesión, abrir cada sección, recargar cada una sin quedarse en "Cargando...".

### Suposiciones sobre producción
- Ningún tenant de producción usa hoy `cashSessions` con movimientos (la tabla es nueva y nada la lee).
- Un tope de $100,000 por movimiento es razonable para estas tiendas.
- Point, ventas en efectivo y el flujo de abrir/cerrar no cambian de resultado cuando no hay movimientos
  (`expectedCash` idéntico al actual). Se prueba que con 0 movimientos el cierre da el mismo número que hoy.

### Preguntas para el dueño (respondidas 2026-12-08: 1 a 5 = sí, tal como están; Kiro despliega con la caja cerrada o fuera de horario)
1. Tope de $100,000 por movimiento: ¿bien?
2. ¿El cajero puede ver, en el POS, la lista de movimientos de la caja abierta (sin esperado ni totales)? Propongo que sí, para evitar duplicados.
3. Anular en una sesión cerrada queda bloqueado hasta reabrirla (caso 9). ¿De acuerdo?
4. Despliegue: ¿se hace con la caja cerrada/fuera de horario (caso 14)? Con la detección no se pierde información de todos modos.
5. Motivo: mínimo 3 y máximo 200 caracteres.

---

## Preguntas abiertas (RESUELTAS)

1. **Atar ventas a la sesión** → RESUELTO: agregar `cashSessionId` nullable a `sales`.
   - Ventas nuevas (con módulo activo) llevan el id de la sesión abierta.
   - Ventas históricas quedan en `NULL` = "anteriores al sistema de cajas". **Sin backfill**
     (no se inventan sesiones retroactivas). Cero impacto en analytics/reportes existentes
     (siguen usando `saleDate`/`paymentMethod`).

2. **Reapertura por cierre accidental** → RESUELTO:
   - Abrir y cerrar caja normal = cualquiera con `sales.create` (cajeros, gerentes, admins).
   - **Reabrir una sesión cerrada por accidente = solo admin/gerente (`users.manage`)** —
     acción de supervisión/corrección. Endpoint `POST /api/admin/cash-session/:id/reopen`.

3. **Cierre olvidado (sesión abierta de un día anterior)** → RESUELTO:
   - Al intentar ABRIR, si hay una sesión abierta de un día de negocio anterior, el sistema
     exige **cerrar esa sesión pendiente primero** (no bloquea indefinidamente).
   - El cierre tardío se hace **directo** (conteo a ciegas normal), SIN flujo de aprobación
     bloqueante (evitaría el inicio del nuevo día). Se marca con bandera `lateClose: true`
     + audit log (día que correspondía vs cuándo se cerró).
   - En el historial de cajas, los cierres tardíos aparecen **destacados** (badge) para
     monitoreo. El admin/gerente investiga patrones; no autoriza previamente.

4. **Ventas con terminal/online (tarjeta)** → RESUELTO: NO afectan el efectivo esperado.
   El gate NUNCA bloquea cobros con terminal/online (no tocan la caja física). Aparecen
   solo como informativos en el snapshot del reporte.

---

## Alcance Fase 1 (implementación)
1. Schema `cash_sessions` + enum + migración (sin backfill: tabla nueva, vacía)
2. Config `modules.cashSessions` + toggle en Configuración
3. Backend: endpoints open/close/current + validaciones de concurrencia + gate en creación
   de venta + snapshot de ventas por método al cierre
4. (Decisión Q1) `cashSessionId` en `sales` si se opta por atar por sesión
5. POS: gate + modal de apertura + modal de cierre (blind) + reporte post-cierre
6. Historial de sesiones (lectura)
7. Verificar builds, probar en staging
