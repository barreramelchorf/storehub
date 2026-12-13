---
estado: APROBADO (2026-12-08) por el dueño vía Kiro. Respuestas en la sección 12.
rama: feat/loyalty-search (desde main e505f05)
producto: Lealtad (solo). El POS aparece únicamente como integración (sección 7).
---

# Búsqueda central de tarjetas de lealtad + sección Tarjetas para cajeros

## 1. Producto: ¿necesita POS?

No. La búsqueda y "Entregar tarjeta" funcionan en una tienda con solo Lealtad (Lealtad → Escáner y
Lealtad → Tarjetas). La ventana de lealtad del POS es la **integración** (tienda con ambos productos) y
solo se toca para sustituir su copia de la búsqueda por celular; el resto del POS no cambia.

## 2. Estado actual (verificado en main e505f05)

| Pieza | Dónde | Hoy |
|---|---|---|
| Búsqueda por celular, copia 1 | `apps/web/src/app/t/[slug]/admin/loyalty/page.tsx` (`searchByPhone`, ScannerTab) | Exige 10 dígitos y Enter/botón |
| Búsqueda por celular, copia 2 | `.../admin/pos/PosLoyaltyModal.tsx` (`search`) | Igual; solo muestra "N pts" |
| Endpoint | `GET /api/admin/loyalty/cards/by-phone` (`loyalty.scan`) | Solo `status = active`, 10 dígitos exactos, máx. 10 |
| Lista de tarjetas | `GET /api/admin/loyalty/cards` (`loyalty.manage`) | `search` con `ilike` en nombre, celular y correo (sin quitar acentos), 1 petición por tecla |
| Entregar tarjeta | `POST /cards/:id/handoff` y `GET /cards/:id/handoff/:handoffId` (`loyalty.manage`) | Ya aplica `handoffBlockedReason` → `cardDeliveryProblem` |
| Pestañas | `page.tsx`: cajero (solo `loyalty.scan`) ve solo Escáner | `canManage` esconde las demás |

Rutas de lealtad con `loyalty.scan` (el cajero ya las usa y **no cambian**): `/scan`, `/redeem`, `/operate`
(gastar saldo con QR), `/cards/by-phone`. Todo lo demás de `/api/admin/loyalty/*` es `loyalty.manage`.

## 3. Diseño

### 3.1 Un endpoint

`GET /api/admin/loyalty/cards/search?q=<texto>[&inactive=1]` con `loyalty.scan` (admin, gerente y cajero la tienen).

Interpretación de `q` (función pura `parseCardQuery`, en `apps/api/src/lib/loyalty/card-search.ts`, con pruebas):

1. Se recorta y los espacios repetidos se colapsan. Máximo 60 caracteres (más → 400).
2. **Tiene alguna letra → búsqueda por nombre.**
   - Se separa en palabras. Debe haber al menos una palabra de **3 letras o más**; las palabras más cortas
     también filtran (`maria l`), pero sola no basta (`ma lu` se rechaza).
   - Una tarjeta coincide si **cada palabra** aparece dentro de su nombre (en cualquier posición y en
     cualquier palabra), sin importar acentos ni mayúsculas.
   - La normalización se hace **en SQL en los dos lados**: `unaccent(lower(x))`. Así `jose` encuentra
     `José`, `JOSÉ` y `Jose`. Consecuencia que conviene saber: `unaccent` trata `ñ` como `n`, por lo que
     `nino` encuentra `Niño` y `Muñoz` se encuentra con `munoz`. Es lo deseable para un cajero con teclado
     de celular.
   - Los comodines de LIKE (`%`, `_`, `\`) del texto se escapan: no se pueden usar para barrer.
3. **Sin letras → celular.** Se queda solo con dígitos (acepta espacios, guiones, paréntesis, `+52`,
   `521`). Si son 10 dígitos (tras quitar `52`/`521`, usando el `normalizeMxPhone` que ya existe) coincide
   el número completo. Si son de 4 a 9 dígitos coinciden los **últimos** N dígitos. Menos de 4 → 400.
   Se compara contra `right(regexp_replace(customer_phone,'[^0-9]','','g'), N)`, igual que hoy, así que
   los números viejos en formato libre (`55 4578 3005`) siguen funcionando.
4. Siempre `tenant_id = request.tenant.id` en la consulta. Orden: nombre, luego `created_at desc`. **Máximo 10**,
   sin paginación (ni para cajero ni para este endpoint).

Respuesta para cualquier usuario con `loyalty.scan`:

```json
{ "items": [{ "id", "customerName", "phoneLast4": "3005", "status", "points", "balanceCents",
              "usesLeft", "expiresAt", "program": { "id", "name", "cardType", "active" },
              "delivery": null | { "short": "Cupón usado" } }] }
```

- **Nunca** correo, celular completo ni fecha de nacimiento (ni para admin en este endpoint: el detalle
  completo del admin sigue en `GET /cards` y `GET /cards/:id`, con `loyalty.manage`).
- Los campos de saldo/puntos son los mismos que hoy devuelve `by-phone` (no se agrega información nueva a lo
  que el cajero ya veía al buscar por celular), salvo `phoneLast4`, `status` y `program.active`.
- `delivery` = `cardDeliveryProblem(...)?.short` calculado en el servidor, para que la pantalla no repita la regla.

### 3.2 Qué estados se muestran (anuladas, bloqueadas, programa inactivo)

| Dónde | Tarjeta bloqueada o anulada | Programa inactivo |
|---|---|---|
| Escáner y ventana del POS (sin `inactive=1`) | **No aparece**, como hoy (`by-phone` solo devuelve activas). Si no hay resultados: "No hay ninguna tarjeta activa con ese dato." | Aparece con la etiqueta "Programa inactivo" y **sin botón de sellar/agregar** (hoy `/scan` responde 409 "Programa inactivo" y el POS también). Excepción: regalo y cashback de programa inactivo siguen pudiendo ver saldo/gastar, como en `/scan` l.581 |
| Pestaña Tarjetas (cajero, `inactive=1`) | Aparece con etiqueta "Bloqueada" o "Anulada" y **"Entregar tarjeta" desactivado** con el texto de `cardDeliveryProblem` | Aparece con etiqueta; entregar sigue permitido (la tarjeta existe y el cliente puede querer instalarla) |
| Lista del admin/gerente | Igual que hoy (filtros y etiquetas existentes) | Igual que hoy |

`inactive=1` solo cambia qué estados se incluyen; no da acceso a más datos.

### 3.3 Un componente

`apps/web/src/app/t/[slug]/admin/loyalty/CardSearch.tsx` → `<CardSearch token renderAction includeInactive />`.
Lo usan: ScannerTab, PosLoyaltyModal y la pestaña Tarjetas del cajero. `renderAction(card)` lo pone cada pantalla
(Registrar visita / Ver saldo / Agregar / Entregar tarjeta). El componente se encarga de todo lo demás:

- Un campo "Nombre o celular". Teclado de texto (`inputMode` por defecto) porque el campo acepta ambos.
- **Debounce 300 ms**, sin Enter. Menos de 3 letras o 4 dígitos: no se llama al servidor y se muestra
  "Escribe al menos 3 letras del nombre o 4 dígitos del celular".
- **Respuestas fuera de orden:** cada búsqueda lleva un `AbortController` y un número de secuencia; al escribir
  se cancela la anterior y, si aun así una respuesta vieja llega, se descarta porque su número ya no es el último.
  Al vaciar el campo o desmontar: se cancela y se limpian resultados. Se muestra "Buscando…" solo para la última.
- Errores: 429 → el mensaje del servidor ("Demasiadas búsquedas…", sección 4); otros → "No se pudo buscar".
- Mientras el cajero escribe y hay resultados viejos en pantalla, no se pueden tocar botones de acción de
  resultados que ya no corresponden al texto actual (se atenúan hasta que llegue la respuesta nueva), para
  no sellar la tarjeta equivocada.

### 3.4 Endpoint viejo

`/cards/by-phone` **se queda sin cambios** en esta entrega. Motivo: despliegue gradual. Durante unos minutos
pueden convivir pods web viejos (llaman `by-phone`) con pods API nuevos, y al revés (web nuevo llamando
`/cards/search` en un API viejo devuelve 404 y el cajero vería "No se pudo buscar" hasta que termine el
rollout). Se quita en una entrega posterior; lo anoto en `TECH_DEBT.md`.

### 3.5 Pestaña Tarjetas para el cajero

- Pestañas del cajero: **Escáner** y **Tarjetas** (hoy solo Escáner). Campañas y Programa siguen solo para `loyalty.manage`.
- Tarjetas (cajero) = `<CardSearch includeInactive>` con una acción: **Entregar tarjeta** (abre `HandoffModal`).
  Sin lista completa, sin filtros, sin vendedor de regalo, sin detalle. Resultados: nombre y "···· 3005".
- **Servidor:** `POST /cards/:id/handoff` y `GET /cards/:id/handoff/:handoffId` pasan de `loyalty.manage` a `loyalty.scan`, y dentro:
  - Si el usuario no tiene `loyalty.manage` y el tipo de la tarjeta es `gift` o `cashback` → **403** "Solo un administrador o gerente puede entregar esta tarjeta."
  - Para todos: `handoffBlockedReason` sigue aplicando (409 cupón usado/vencido, descuento vencido, bloqueada, anulada).
  - La auditoría actual (`loyalty_card_handoff`, con `userId`) ya queda registrada por cada entrega.
- **Todo lo demás se queda en `loyalty.manage`:** bloquear, desbloquear, anular, borrar, ajustar, revertir,
  recargar (`topup`), vender regalo/descuento, programas, campañas, lista y detalle de tarjetas. Una prueba
  recorre cada ruta de esa lista con token de cajero y exige 403 (sección 6).

### 3.6 Admin y gerente

Sin cambios de permisos. La lista de Tarjetas usa el mismo emparejador del servidor (palabras, sin acentos,
celular normalizado, más correo como hoy) y la caja de búsqueda pasa a debounce de 300 ms (hoy dispara una
petición por tecla). La lista **no** usa `<CardSearch>`: tiene paginación, filtros y todas las columnas
(correo, instalación). Solo comparte la función SQL. Aquí no se exige mínimo de letras (el admin ya puede ver
la lista completa).

## 4. Raspar la base de clientes

Amenaza: un cajero (o un token robado) lanza cientos de búsquedas (`mar`, `gar`, `lop`…) y junta nombres y
últimos 4 dígitos de todos los clientes.

| Medida | Cifra propuesta | Razón |
|---|---|---|
| Mínimo de caracteres | 3 letras / 4 dígitos | No se puede pedir `a` y listar todo |
| Máximo de resultados | 10, sin paginar | No hay "página 2" |
| Datos mínimos | nombre + últimos 4 dígitos | Sin correo, sin celular completo |
| Límite de peticiones por usuario | **60 por minuto** (`@fastify/rate-limit` en la ruta, llave = `tenantId:userId`) | Escribir "maria lopez" en vivo son 3-6 peticiones; 60/min deja margen a un mostrador ocupado |
| Límite de tarjetas distintas reveladas por cajero | **más de 300 tarjetas distintas en 10 min → 429 durante 10 min**, una fila en `audit_log` al empezar el bloqueo | Es la medida que de verdad frena el barrido: 60/min × 10 resultados = 600 filas/min sin ella. Un cajero normal con un cliente por minuto ve ≤ 100 tarjetas distintas en 10 min. Se cuentan IDs distintos (Redis, ZSET + Lua, mismo patrón que `code-guard.ts`), así que escribir "maria" letra por letra no suma |
| Quién queda exento del límite de distintas | `loyalty.manage` (admin/gerente ya ven toda la lista) | Siguen bajo el de 60/min |
| Redis caído o sin configurar | Se omite el límite de distintas y se registra (fail open, igual que `code-guard`); queda el de 60/min | Mismo criterio ya aprobado para D13 |

Qué **no** reutilizo de `code-guard.ts`: la lógica de conteo (cuenta códigos *inválidos*, aquí cuento tarjetas
*válidas* distintas, con otra llave y otro mensaje). Sí reutilizo el patrón (script Lua atómico, `getRedis()`,
fila de auditoría una sola vez, fail open). Va en `lib/loyalty/search-guard.ts`.

Mensaje al cajero (429): "Hiciste muchas búsquedas seguidas. Espera unos minutos e intenta de nuevo. Si
necesitas ayuda, avisa a un administrador." El escáner por QR y `/scan` por `cardId` **no** se bloquean por esto.

Las cifras (60 / 300 / 10 min) son propuestas; las dejo como constantes exportadas y el dueño puede cambiarlas.

## 5. Rendimiento (migración 0046, condicional)

Principio: primero medir, luego decidir.

1. Sembrar 10,000 tarjetas de prueba (`@loyalty-test.invalid`, nombres con acentos, ñ, celulares con formatos
   mixtos) en una tienda del Docker Compose, y medir con `EXPLAIN (ANALYZE, BUFFERS)` y con HTTP real (p50/p95
   de 200 búsquedas) los tres casos: nombre de una palabra, nombre de dos palabras, últimos 4 dígitos.
2. La consulta siempre filtra por `tenant_id` (ya hay `loyalty_cards_tenant_idx`) y trae como máximo 10 filas.
   Sospecho que la lectura de las filas de una tienda con `unaccent(lower(name))` es de milisegundos.
3. **Criterio:** si el p95 con 10,000 tarjetas pasa de **50 ms** en la base, agrego `0046_loyalty_card_search_idx.sql`:
   - función `immutable_unaccent(text)` (`unaccent` es STABLE y no sirve en un índice),
   - `CREATE EXTENSION IF NOT EXISTS pg_trgm`,
   - índice GIN trigram sobre `immutable_unaccent(lower(customer_name))` con `IF NOT EXISTS`,
   - para celular, índice sobre `right(regexp_replace(customer_phone,'[^0-9]','','g'), 4)` solo si hace falta.
   Es solo un índice (no restringe datos, no hay consulta de verificación de producción). Detalles a decidir con
   Kiro si se llega ahí: la tabla bloquea escrituras durante `CREATE INDEX` (segundos con decenas de miles de
   filas; `CONCURRENTLY` no corre dentro de la transacción de la migración) y `pg_trgm` debe estar disponible en
   la imagen de Postgres 17 de producción.
4. Si no pasa de 50 ms, **no hay migración** y lo reporto con los números. Se usará 0046 solo si hace falta (0045 es de la sesión de caja).

## 6. Casos especiales y su prueba

Todos con prueba automatizada salvo donde se indica. U = unitaria (vitest), E = e2e API (Docker Compose), B = navegador.

| # | Caso | Comportamiento | Prueba |
|---|---|---|---|
| 1 | Acentos / mayúsculas | `jose`, `JOSE`, `José`, `jOsÉ` → encuentran "José Pérez" | U (parser) + E |
| 2 | ñ | `nino` encuentra "Niño", `muñoz` encuentra "Muñoz" y "Munoz" | E |
| 3 | Dos espacios y bordes | `  maria   lopez ` = `maria lopez`; "María  López" (2 espacios guardados) se encuentra | U + E |
| 4 | Cualquier palabra | `lopez` encuentra "María López Ruiz"; `ruiz maria` (otro orden) también | E |
| 5 | Mínimos | `ma` y `ma lu` → 400/sin llamada; `mar` ok; `123` → 400; `1234` ok | U + E + B |
| 6 | Celular formatos | `55 4578 3005`, `55-4578-3005`, `+52 55 4578 3005`, `+521 55 4578 3005`, `(55) 4578-3005` → misma tarjeta; `3005` y `578 3005` → por últimos dígitos; guardado como `55 4578 3005` también | U + E |
| 7 | Comodines | `%%%`, `_ _ _`, `a%b` no devuelven todo (se escapan; `%%%` ni tiene letras ni 4 dígitos → 400) | U + E |
| 8 | Máximo 10 | 15 tarjetas "Garcia" → 10 resultados, sin campo de página | E |
| 9 | Otra tienda | Tarjeta de la tienda B con el mismo nombre/celular nunca sale con token de A (y viceversa) | E (2 tenants) |
| 10 | Datos mínimos | La respuesta no contiene `customerEmail`, `customerPhone`, `birthDate`, `authToken`, `serialNumber` (se revisa la clave y se hace `JSON.stringify` + búsqueda de los valores sembrados) | E |
| 11 | Respuesta fuera de orden | La respuesta lenta de "mar" llega después de la de "maria"; la pantalla muestra solo "maria" | U (componente, relojes y promesas controladas) + B (API lenta simulada con interceptación de red) |
| 12 | Vaciar el campo | Cancela la petición en vuelo y limpia resultados | U + B |
| 13 | Límite 60/min | La petición 61 en un minuto → 429 con mensaje en español; otro usuario de la misma tienda no se ve afectado | E |
| 14 | Límite de distintas | Con constantes bajas por variable de entorno en Compose: tras N tarjetas distintas → 429, una sola fila de auditoría, el escáner QR sigue funcionando, el gerente no se bloquea; repetir la misma búsqueda no suma | U (Lua con Redis real o `ioredis-mock` si ya está en el repo) + E |
| 15 | Redis caído | La búsqueda responde 200 y registra el aviso | U |
| 16 | Cajero y rutas de gestión | Con token de cajero: `GET /cards`, `GET /cards/:id`, `POST /cards/:id/{void,block,unblock,adjust,topup,balance-adjust}`, `DELETE /cards/:id`, `POST /movements/:id/reverse`, `POST /gift-cards`, `POST /discount-cards`, programas, campañas, expiry → **403**. La prueba se arma con la lista de rutas registradas, para que una ruta nueva sin permiso explícito falle | E + U (recorre `app.printRoutes`/tabla de rutas) |
| 17 | Entregar, cajero | Sellos, cupón disponible y descuento vigente → 201. Regalo y cashback → **403**. Cupón usado/vencido, descuento vencido, bloqueada, anulada → 409 con el texto de `cardDeliveryProblem`. Tarjeta de otra tienda → 404 | E |
| 18 | Entregar, gerente/admin | Igual que hoy, incluso regalo y cashback | E (se ajustan las pruebas existentes de handoff si las hay) |
| 19 | Entregar deja auditoría | `audit_log` con el `userId` del cajero | E |
| 20 | Cajero en pantalla | Ve Escáner y Tarjetas; en Tarjetas solo el buscador; sin botones de bloquear/anular/borrar/ajustar/recargar/vender; en una tarjeta de regalo, "Entregar" no se ofrece (texto: "Solo administrador o gerente") | B (celular, 390×844) |
| 21 | Anulada / bloqueada / inactivo | Ver 3.2 | E + B |
| 22 | Buscar no canjea | Desde resultados solo se llama `/scan` con `cardId` + `via: 'phone'`; nunca `/redeem` ni `/operate` (se mantiene la regla actual de que el canje y el gasto son solo por QR) | E (se mantienen `loyalty-redeem`/`loyalty-gift` existentes) |
| 23 | POS liga tarjeta encontrada por nombre | En la ventana del POS: buscar por nombre → Agregar → la tarjeta queda en el carrito, la venta se cobra y registra el sello; mismo resultado que por celular | E (`pos-loyalty`) + B |
| 24 | Dos clics rápidos en un resultado | Un solo `add` (ya existe `busy`); sin tarjeta duplicada en la venta | B |
| 25 | Versión mixta | `by-phone` sigue respondiendo igual que antes | E (las pruebas existentes que lo usan se mantienen) |

## 7. Qué se reutiliza y qué no

Reutilizo:
- `HandoffModal` tal cual (recibe `card.id` y `card.customerName`; ya sabe mostrar errores 403/409 del servidor).
- `cardDeliveryProblem` / `handoffBlockedReason` (servidor, y el texto corto en la lista).
- `normalizeMxPhone` de `@storehub/schemas` para el celular completo.
- `requirePermission`, `getRedis`, patrón de `code-guard.ts`, `@fastify/rate-limit` ya registrado.
- `ConfirmDialog`: **no hay** acción destructiva nueva en esta entrega (entregar no pide confirmación hoy, y el cajero
  no tiene bloquear/anular), así que no se usa. Los diálogos de confirmación existentes de la lista del admin no se tocan.
- `QrScanner`, `api()` y React Query (la lista del admin).

No reutilizo y por qué:
- **`by-phone`**: se queda para el despliegue gradual (3.4); el componente nuevo ya no lo llama.
- **El SQL de `GET /cards`** como endpoint del cajero: devuelve correo y celular completos; el cajero necesita otro
  conjunto de campos. Comparten la función del emparejador (palabras/acentos/celular), no la respuesta.
- **`CardsTab` completo para el cajero**: trae lista completa, filtros, detalle y botones de gestión. Para el cajero
  se hace una pestaña nueva y pequeña basada en `<CardSearch>`.
- **`code-guard.ts`** directamente (4).

## 8. Plan de verificación (para el reporte)

1. `npx tsc --noEmit -p apps/api/tsconfig.json`, `pnpm --filter @storehub/api test`, `pnpm --filter @storehub/web test`, `pnpm --filter @storehub/web build` (Node 22, pnpm 9.15.4).
2. `pnpm e2e` (api) en Docker Compose, con `POINT_MOCK=true`, migraciones aplicadas, datos `@loyalty-test.invalid` que se borran al final.
3. Medición de 10,000 tarjetas (sección 5) con las cifras en el reporte.
4. Navegador con la **imagen de producción** (`docker compose -f docker-compose.yml -f docker-compose.prod-image.yml up --build -d`). La suite `apps/web/e2e-browser` **no existe aún en esta rama** (viene de otra tarea); si no está en main al terminar, escribo un script headless (Playwright) con estos casos mínimos de AGENTS.md: iniciar sesión, abrir cada sección, recargar cada sección con la sesión abierta (sin quedarse en "Cargando…"), cerrar sesión y entrar con otro usuario, cajero solo ve lo suyo; más lo de esta tarea: cajero en 390×844 busca por nombre y por celular, entrega una tarjeta de sellos, no ve botones de gestión, no puede entregar una de regalo; el POS liga una tarjeta encontrada por nombre; respuesta lenta fuera de orden.
5. No se puede verificar: Apple/Google Wallet reales (el QR de entrega abre la página de recuperación; se comprueba que el enlace se genera y la página abre, no la instalación en un iPhone), Point real.

## 9. Suposiciones sobre producción (para que Kiro las verifique)

- `unaccent` existe en producción (la migración 0002 lo crea; las notas dicen que ya estaba a mano). Verificar: `select extname from pg_extension where extname='unaccent'`.
- Una tienda tiene como mucho unas decenas de miles de tarjetas (Xalli: verificar el conteo actual).
- Los celulares guardados pueden venir en formato libre; no todos tienen 10 dígitos. Tarjetas sin celular simplemente no coinciden por celular.
- Los cajeros reales usan el escáner desde el celular: la pantalla debe funcionar a 390 px de ancho.
- Ningún cajero usa hoy la pestaña Tarjetas (no existe para ellos), así que no hay costumbres que romper.

## 10. Riesgos y preguntas para el dueño

1. **El cupón también es valor al portador.** Se pide permitir entregar cupón a cajeros. Un cupón disponible
   (con su QR) puede pasarse a otro teléfono igual que un saldo, aunque de valor normalmente menor y de un solo
   uso. ¿Se mantiene "sí para cupón" o se limita a sellos y descuento (con cupón solo admin/gerente)? Propongo mantener
   lo decidido (cupón sí) y que quede en auditoría quién lo entregó; lo cambiar sería una línea en la lista de tipos.
2. **Un cajero puede invalidar el enlace de entrega vigente de otro** (el servidor ya expira el enlace anterior
   al crear uno nuevo). Es el comportamiento actual para admin/gerente; no lo cambio.
3. **Visibilidad de tarjetas bloqueadas para el cajero.** Propongo ocultarlas en escáner/POS (como hoy) y mostrarlas
   etiquetadas solo en la pestaña Tarjetas. ¿De acuerdo?
4. **Cifras del límite** (60/min; 300 distintas/10 min). ¿De acuerdo o las ajusto?
5. **Nombre y últimos 4 dígitos son datos personales** a la vista de cualquier cajero que busque. Es lo decidido; deja
   rastro solo de límite, no hay bitácora de cada búsqueda (guardarla sería registrar nombres/teléfonos en logs). Si el dueño
   quiere bitácora de búsquedas, se guardaría solo `userId`, hora y cantidad de resultados, nunca el texto buscado.
6. `ñ` = `n` al buscar (por `unaccent`). Si se prefiere distinguirlas, hay que cambiar el normalizador.

## 11. Alcance y archivos que se tocarían

- API: `lib/loyalty/card-search.ts` (nuevo: parser + SQL), `lib/loyalty/search-guard.ts` (nuevo), `routes/loyalty-admin.ts`
  (ruta `/cards/search`, `/cards` usa el emparejador, permisos de handoff), `lib/rate-limits.ts` (cifras), pruebas.
- Web: `loyalty/CardSearch.tsx` (nuevo), `loyalty/page.tsx` (ScannerTab, pestañas del cajero, debounce de la lista),
  `pos/PosLoyaltyModal.tsx`.
- Docs: `.kiro/steering/permissions.md` (cajero: Tarjetas y entregar), `TECH_DEBT.md` (quitar `by-phone`), `SECURITY.md` solo si esto
  corresponde a un hallazgo (a revisar; no lo creo).
- Migración: ninguna salvo que la medición lo pida (0046).
- Fuera de alcance: renombrar `via: 'phone'` en `/pos/loyalty/scan` (sigue significando "no por QR"), cambiar reglas de canje o gasto, portada/landing/demos.

## 12. Decisiones del dueño (2026-12-08)

1. Cupón: el cajero sí lo entrega; queda en auditoría quién lo entregó.
2. Un cajero puede invalidar el enlace vigente de otro: se queda como hoy.
3. Bloqueadas/anuladas: ocultas en escáner y POS; visibles con etiqueta solo en la pestaña Tarjetas.
4. Límites: 60 por minuto por usuario y 300 tarjetas distintas en 10 minutos (constantes exportadas).
5. Sin bitácora de búsquedas: no se guarda el texto buscado.
6. `ñ` = `n` al buscar.
Verificado por Kiro en producción: `unaccent` instalada, `pg_trgm` disponible (no instalada), 316 tarjetas en total.
Si la medición con 10,000 tarjetas no pasa de 50 ms (p95), no se hace migración.

## 13. Correcciones de la revisión de 7bfaeb4 (2026-12-08)

1. **Prueba de permisos con las rutas reales.** `loyalty-route-permissions.test.ts` ya no lee el código con una regex: registra cada
   módulo de `routes/` en Fastify, recoge las rutas con `onRoute` y llama cada `/api/admin/loyalty/*` con `app.inject` como (a) usuario
   sin permisos, (b) cajero (solo `loyalty.scan`) y (c) admin. Exige 403 "Forbidden" para (a) y para (b) en todo lo que no esté en la lista
   permitida, y que con `loyalty.scan` + `loyalty.manage` todas pasen (un permiso mal escrito o desconocido deja la ruta cerrada para todos y
   falla la prueba). Una ruta registrada con `app.route({...})` y sin permiso también falla.
2. **Saldo por nombre.** En `GET /cards/search`, quien no tiene `loyalty.manage` recibe `balanceCents: null` en tarjetas de regalo y cashback. La
   pantalla del cajero dice "Saldo: se ve al escanear el QR" y no ofrece "Ver saldo" en el escáner (ofrece "Escanea su QR"). Admin y gerente sin
   cambio.
   *Límite que queda (no se cambió):* `POST /scan` con el `id` de la tarjeta y `via: 'phone'` sigue devolviendo el saldo de una tarjeta de
   regalo o cashback a cualquier cajero que conozca ese `id` (es lo que usan los pases viejos cuyo QR trae el UUID, y el servidor no puede saber si el
   UUID vino de una búsqueda). El `id` se obtiene de la búsqueda, así que quien llame la API directamente con un token de cajero todavía puede ver ese saldo;
   la pantalla ya no lo ofrece. Cerrarlo del todo implica decidir qué pasa con los pases viejos. `GET /cards/by-phone` (endpoint viejo, se quitará) también
   devuelve `balanceCents`, pero exige el celular completo.
3. **Orden del límite de 60/min.** El permiso (`requirePermission`) corre antes que el límite (el limitador se ejecuta en `preHandler`, después de
   los `preHandler` de la ruta). Prueba e2e: un usuario sin `loyalty.scan` hace 70 intentos y recibe 403 en todos (nunca 429).

**Riesgo aceptado (sin cambio de código):** al entregar una tarjeta importada sin celular, el enlace pide completar datos y quien lo abra podría poner
otro número. Solo aplica a sellos, cupón y descuento (regalo y cashback solo admin/gerente), y cada entrega queda en `audit_log` con el usuario.
También se quedan como están: `inactive=1` abierto a `loyalty.scan`, la latencia con Redis caído (cada comando se rinde a los 300 ms) y `includeInactive`.
