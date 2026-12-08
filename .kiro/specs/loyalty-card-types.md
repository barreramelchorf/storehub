# Tipos de tarjeta de lealtad (cupón, cashback, regalo, descuento)

Estado: **decisiones cerradas (sección 10). Partes 1 a 5 construidas, listas para revisión de la sesión integradora** (2026-12-07). La parte 6 (importación con saldo desde WonCards) queda fuera: Fernando confirmó que no hace falta migrar saldos. Entrega: sección 16.
Rama: `feat/loyalty-card-types`. Origen: gap G1 de `analisis-loyalty-vs-woncards.md` (sección 1.1).

## 1. Alcance

Agregar cuatro tipos de tarjeta al producto de lealtad, además de la de sellos que ya existe y que **sigue siendo el tipo por defecto**.
Solo escáner de Lealtad y panel `/admin/loyalty`. **No se toca** `routes/sales.ts`, `routes/point.ts`, `lib/loyalty/pos*.ts`, `routes/pos-loyalty.ts` ni la página del POS
(excepción pendiente de tu permiso: caso C1, una guarda de una línea). Donde un tipo necesita el monto de la compra, el cajero lo captura en el escáner.

| Tipo | Qué es | Estado de la tarjeta |
|------|--------|----------------------|
| `stamps` (hoy) | Sellos/puntos, premio al llegar a la meta | `points` |
| `coupon` | Cupón de uno o pocos usos para atraer clientes | usos disponibles + vigencia |
| `cashback` | % de cada compra que regresa como saldo | saldo en pesos |
| `gift` | Saldo prepagado que se regala | saldo en pesos |
| `discount` | Descuento permanente para quien porta la tarjeta | % fijo del programa |

## 2. Qué se reutiliza y qué no

| Pieza | Uso |
|-------|-----|
| `lib/loyalty/movements.ts` | **Se reutiliza y se amplía.** Los movimientos nuevos (`accrueCashback`, `spendBalance`, `loadBalance`, `redeemCoupon`, `useDiscount`, `reverseMovement`) viven ahí, junto a `addStamp`/`redeemPrize`. Las rutas solo llaman. |
| `loyalty_transactions` (libro de movimientos) | Se reutiliza; se le agregan columnas de dinero (4.3). No se crea una tabla de saldos aparte. |
| `request_id` único (migración 0036) | Se reutiliza como clave de idempotencia por operación, igual que el canje. |
| `card-handoff.ts` ("Entregar tarjeta") | Se reutiliza para entregar una tarjeta de regalo vendida en caja. |
| `install-state*.ts`, `push-dispatcher.ts` (`sendCardUpdate`), `campaigns.ts`, `scheduled-notices*.ts` | Se reutilizan sin cambios de mecanismo; solo cambia el texto y los datos que arma `pass-builder.ts`. |
| `renderNotification`, `displayFirstName` | Se reutilizan. Se agregan variables `{saldo}`, `{monto}`, `{descuento}`; la salida para sellos debe quedar idéntica (prueba). |
| `apple-pass.ts`, `google-pass.ts`, `wallet-assets.ts` | Se reutilizan. Un solo constructor por plataforma con ramas por tipo, no un archivo por tipo (propuesta, ver 5). Imágenes de Google siguen siendo archivos por contenido. |
| Web: `QrScanner`, `ConfirmDialog`/`useConfirmDialog`, `PassPreview` | Se reutilizan. Nada de `alert()`/`confirm()`. Botones ≥ 40 px. |
| `import-cards.ts` | Se reutiliza con una columna opcional `saldo` (parte 6). |
| **NO se reutiliza:** `points` para dinero | El saldo en pesos va en columna propia (`balance_cents`). `points` alimenta `stampState`, `earnedPrizeNow`, avisos de premio y la tarjeta visual; mezclar pesos ahí rompería sellos. |
| **NO se reutiliza:** `dailyLimitReached` para dinero | Cuenta `earn` hechos por una persona; cashback puede acumularse varias veces al día. Los movimientos de dinero usan tipos propios y no entran a ese conteo. |
| **NO se reutiliza:** `/api/admin/loyalty/adjust` tal cual para dinero | Hace `Math.max(0, …)` y guarda el `delta` original aunque se haya recortado: libro y saldo se desfasan. Para dinero se rechaza en vez de recortar. |

## 3. Modelo de datos (migraciones desde 0041; 0040 es de la demo de la landing, a mano e idempotentes)

### 3.1 `loyalty_programs`
- `card_type text not null default 'stamps'` con `CHECK (card_type in ('stamps','coupon','cashback','gift','discount'))`.
  Los programas existentes quedan en `stamps` por el default (Postgres 17 no reescribe la tabla). No se cambia ninguna columna existente.
- `type_config jsonb not null default '{}'`: reglas por tipo, validadas con Zod (unión discriminada por `card_type`), igual que `notifications`:
  - `coupon`: `description`, `uses` (default 1), `validUntil` o `validDays` desde que se emite, `maxCards` (tope opcional).
  - `cashback`: `percentBp` (puntos base: 500 = 5 %), `minPurchaseCents`, `maxOperationCents`.
  - `gift`: `maxOperationCents`, `expiresMonths` (null = sin vencimiento), `allowTopUp`.
  - `discount`: `percentBp`, `validUntil` o `validDays` opcional.
  - común: `enrollment: 'public' | 'staff'` (quién puede emitir tarjetas; `gift` solo `staff`).
- **El tipo no se puede cambiar** una vez que el programa tiene tarjetas (409). Se elige al crear.
- Prueba para el `CHECK`/default: columna nueva, no hay datos previos que validar. Query de verificación antes de desplegar: `select count(*) from loyalty_programs where card_type <> 'stamps'` debe dar 0.

### 3.2 `loyalty_cards`
- `balance_cents integer not null default 0 CHECK (balance_cents >= 0)`. Último seguro contra saldo negativo, además de la lógica (sección 4.2).
- `expires_at timestamp null`: vigencia de la tarjeta (cupón, descuento, regalo con vencimiento). El canje/uso lo revisa al momento; no hace falta un cron para que deje de funcionar.
- `uses_left integer null`: usos disponibles del cupón (se inicializa con `uses`). `points` **no** se reutiliza para cupón: así un sello perdido (caso 30) no regala un uso de más.
- `points` sigue igual.

### 3.3 `loyalty_transactions` (el libro)
- Tipos nuevos en el enum `loyalty_tx_type`: `topup` (carga de saldo), `spend` (gasto de saldo), `cashback`, `coupon_use`, `discount_use`, `reversal`, `expire`. `ALTER TYPE … ADD VALUE IF NOT EXISTS` en un archivo de migración **propio** (el valor nuevo no puede usarse en la misma transacción que lo crea; ver 0026 como precedente). Los valores existentes (`earn`, `redeem`, `adjust`) no cambian.
- `amount_cents integer null` (con signo: + entra, − sale), `balance_after_cents integer null`, `purchase_cents integer null` (monto de la compra capturado por el cajero), `parent_tx_id uuid null`, `reverses_tx_id uuid null` con índice único parcial (un movimiento solo se revierte una vez).
- Las filas viejas quedan con `NULL` en esas columnas. `points` y `balance_after` se siguen llenando (en tipos de dinero `points = 0`).
- **El libro es inmutable** para tipos de dinero: no hay UPDATE ni DELETE. Una corrección es otro movimiento (`reversal` o `adjust`).

### 3.4 Lo que NO cambia
`sale_loyalty_cards`, `loyalty_notice_log`, `loyalty_campaigns`, `apple_pass_registrations`, tablas de ventas.

## 4. Flujos por tipo

### 4.1 Escaneo
El QR es el mismo (`member_code`), así que el escáner no sabe el tipo hasta consultar. `POST /api/admin/loyalty/scan` (acción `auto`):
- `stamps`: **igual que hoy** (suma el sello, `needsChoice` si hay premio).
- Otros tipos: **no modifica nada**; responde `{ card, cardType, needsInput: true, … }` con lo que la pantalla necesita (saldo, % de cashback, descuento, cupón disponible/vencido). El cajero captura y confirma; la operación es una segunda llamada.

Operación: `POST /api/admin/loyalty/operate` con `{ code, via: 'qr'|'phone', op, amountCents?, useBalanceCents?, requestId }`.
- `requestId` obligatorio (uuid por intento, como `redeem`): un doble toque o reintento devuelve el primer resultado (`replay: true`).
- Una transacción con `SELECT … FOR UPDATE` sobre la tarjeta, valida tenant, estado, programa activo, tipo, vigencia; luego mueve dinero con `UPDATE … WHERE balance_cents >= x` y escribe el libro. Los avisos salen después del commit, como hoy.
- **Gastar saldo, canjear cupón y usar descuento solo con QR** (como el canje de premio, decisión 2026-12-05). La búsqueda por celular muestra el saldo en solo lectura. El QR es un valor al portador igual que una tarjeta física; se menciona en 6.
- Permiso: `loyalty.scan` para acumular, gastar, canjear cupón y usar descuento. Carga de saldo, reversa y ajuste: `loyalty.manage` (decisión D4).

### 4.2 Reglas de dinero (todas las que tocan saldo)
1. Centavos enteros. Nunca `float`. El navegador manda texto o centavos; el servidor valida (`^\d{1,7}(\.\d{1,2})?$`, > 0, ≤ `maxOperationCents`).
2. Saldo nunca negativo: bloqueo de fila + `WHERE balance_cents >= x` + `CHECK`. Si no alcanza, 409 con el saldo, sin mover nada.
3. Pago parcial: si la compra es mayor al saldo, el cajero elige "usar todo el saldo ($X)"; el resto se cobra por otro medio. Nunca se usa más que el saldo.
4. Cashback = `floor(base × percentBp / 10000)`, el servidor lo calcula (el navegador solo muestra una vista previa). `base` = compra − saldo usado en esa misma compra (no se gana cashback sobre lo pagado con saldo). Una operación de "compra con saldo" escribe dos filas: `spend` (lleva el `request_id`) y `cashback` (`parent_tx_id` = la primera).
5. El porcentaje vigente se guarda en cada movimiento (`note`/JSON corto); cambiar el programa solo afecta compras futuras.
6. Monto grande o con aspecto de error (≥ umbral del programa): el escáner pide confirmar con `ConfirmDialog` mostrando "Compra $200.00 → cashback $10.00". Mismo diálogo antes de cualquier gasto de saldo.
7. Todo movimiento escribe `audit_log` (`loyalty_balance_*`), como `loyalty_redeem`.

### 4.3 Por tipo

**Tarjeta de regalo (`gift`).** Solo `staff` emite: "Vender tarjeta de regalo" (gerente/admin) captura monto y, opcional, nombre/correo; se crea la tarjeta con saldo (`topup`) y se entrega con `card-handoff` (QR de un solo uso). Recarga permitida si `allowTopUp`. Gasto: 4.2. Vencimiento opcional (D2).
**Cashback (`cashback`).** Inscripción pública como sellos. Compra: el cajero captura el monto, confirma, se acumula. Gasto: igual que regalo. Bono de bienvenida en pesos: no en v1.
**Cupón (`coupon`).** Inscripción pública (adquisición) con tope `maxCards` y una tarjeta por correo (y por celular si se captura). Canje: `uses_left - 1` donde `uses_left > 0`, con bloqueo y `request_id`. Al agotarse los usos el pase se marca `voided`/expirado (mecanismo que ya existe). Vigencia en `expires_at`, calculada al emitir.
**Descuento (`discount`).** Emisión pública o `staff` (configurable). El escáner muestra "10 % de descuento" bien visible; el cajero lo aplica a mano. Opcional: capturar el monto para registrar el ahorro (`discount_use`, sin mover saldo). Sin límite diario; cada uso queda en el libro.

### 4.4 Correcciones y devoluciones
- `POST /api/admin/loyalty/movements/:id/reverse` (`loyalty.manage`, nota obligatoria): crea un `reversal` ligado al original, una sola vez (índice único). Si el saldo ya no alcanza para revertir un cashback, se revierte `min(saldo, monto)` y la diferencia queda anotada; el saldo nunca queda negativo. Revertir un `spend` o `topup` también respeta el saldo.
- Ajuste manual de dinero: rechaza si dejaría saldo negativo (no recorta).
- Devolución de una compra con cashback/saldo hecha en el POS: **manual** en esta fase (el gerente revierte el movimiento). No se enlaza al POS.
- Tarjeta de cupón canjeada por error: reversa que devuelve el uso, solo si no venció.

### 4.5 Tarjetas anuladas, bloqueadas, borradas
- Bloqueada/anulada: no se gasta, no se acumula, no se canjea (igual que hoy). El saldo se conserva.
- **Anular una tarjeta con saldo > 0 exige un motivo** (reembolsado / traspasado / pérdida aceptada) y deja un movimiento `adjust` que lo lleva a 0. Sin ese paso, el saldo del cliente desaparecería sin rastro.
- **Borrar** (`DELETE /cards/:id`, que hoy borra también el libro): se rechaza para tipos de dinero con movimientos. Se usa anular.
- Volver a inscribirse con el mismo correo tras anular: regalo/cashback empiezan en 0 (no se hereda el saldo; lo que quedó se resolvió al anular).

### 4.6 Vencimiento (decisión D2, 2026-12-06)
- Default: **no vence** (`expiresMonths = null`). El negocio puede activarlo por programa (regalo y cashback; cupón y descuento ya tienen vigencia).
- Se puede cambiar en programas ya emitidos, **con advertencia** en un `ConfirmDialog`: cambiar o activar un vencimiento sobre tarjetas ya emitidas podría infringir leyes de protección al consumidor si no se avisa con al menos 1 mes de anticipación a todos los clientes. Texto prudente ("podría"), sin afirmar una conclusión jurídica.
- `expires_at` vive **en la tarjeta**. Un cambio de regla del programa solo afecta tarjetas emitidas o cargadas después; para aplicarlo a las ya emitidas hay una acción explícita ("Aplicar a tarjetas ya emitidas") con su propia advertencia.
- Recarga: renueva la vigencia de toda la tarjeta (propuesta, ver P1).
- Alargar un vencimiento no necesita advertencia; acortarlo o activarlo sí.

#### Aplicar un vencimiento a tarjetas ya emitidas (P2, 2026-12-06)
Acción "Aplicar a tarjetas ya emitidas" (`loyalty.manage`):
1. El administrador elige la fecha. **El servidor exige hoy + 30 días como mínimo** (criterio de Fernando; no lo verifiqué como plazo legal).
2. Antes de confirmar, `ConfirmDialog` con: cuántas tarjetas con saldo se afectan, cuántas **recibirán el aviso** (`countReachable`) y cuántas no (sin pase instalado o sin alcance en Android), y texto en rojo: "Si tus clientes ya tienen saldo, vencerlo sin avisar con al menos 1 mes de anticipación podría infringir leyes de protección al consumidor. El aviso y las fechas son responsabilidad de tu negocio, no de StoreHub."
3. Al confirmar, en una transacción: `expires_at` de las tarjetas **con saldo > 0** que no tengan ya una fecha anterior, `audit_log` (quién, fecha elegida, tarjetas afectadas) y una campaña de aviso al programa con el texto "Tu saldo de {negocio} vence el {fecha}" (se reutiliza `loyalty_campaigns` y el worker, con cursor y reanudación). Una sola aplicación por programa y fecha (`request_id`), un doble clic no la repite.
4. Botón rojo secundario **"Aplicar antes de 30 días, bajo mi responsabilidad"**: permite una fecha menor, nunca anterior a mañana (jamás con efecto retroactivo). Pide escribir `ENTIENDO` y deja en `audit_log` que el usuario aceptó la responsabilidad. Letras rojas, mismo aviso. Sin ese botón el servidor responde 400.
5. Cancelar antes de la fecha: quita `expires_at` y manda un aviso de que ya no vence; queda en `audit_log`.
6. Cuentas en 0 no se tocan; si se recargan, entran con la regla vigente (P1: recarga renueva la vigencia).
7. Límites que se muestran, no se ocultan: el aviso no prueba que todos se enteraron (Apple/Google solo llegan a pases instalados; Google tiene tope de 3 avisos por 24 h y el resto sube sin notificación).

- Cupón y descuento: pueden vencer (promoción informada). Fin del día de vencimiento en `BUSINESS_TIMEZONE`.
- Regalo y cashback: ver D2. Si se activa vencimiento: se muestra en el pase y en la pantalla de venta, y se agenda un aviso previo (parte 6, kind `expiring` en `scheduled-notices`, una vez por tarjeta y periodo con el `loyalty_notice_log` único que ya existe).
- Al vencer el saldo se registra un movimiento `expire` que lo lleva a 0 (el libro explica por qué bajó). Lo hace un job pg-boss diario del worker existente, idempotente (movimiento único por tarjeta+vencimiento).

## 5. Pase en Apple Wallet y Google Wallet

### Apple (verificado en la guía oficial)
La guía de creación de pases de Apple define el estilo `storeCard` para "tarjetas de lealtad, de descuento, de puntos y **de regalo**", y pide mostrar el saldo en el pase cuando la cuenta lo tiene; `coupon` es para cupones y ofertas especiales (borde perforado e imagen strip); `generic` para lo que no encaja. Fuente: [Pass Design and Creation, Apple](https://developer.apple.com/library/archive/documentation/UserExperience/Conceptual/PassKit_PG/Creating.html).
**Propuesta:** `storeCard` para los cinco tipos (un solo constructor, la misma lógica de web service, `voided`, `expirationDate`). El estilo `coupon` es más fiel al cupón pero añade otro diseño que mantener; se deja como mejora (D1). Campo de saldo (construido): texto (`$1,250.50`) en el campo principal `balance`, sin `currencyCode` ni `changeMessage`; los avisos de movimiento van por el campo "Último aviso" como los demás (un `changeMessage` sobre el valor muestra el aviso genérico en iOS).
Regla de producción: **no se agrega ningún campo con valor de relleno** y no se toca el pase de sellos. Los pases de tipos nuevos nacen con su contenido completo; los pases de sellos ya instalados no cambian. Prueba obligatoria: el `pass.json` de una tarjeta de sellos es idéntico antes y después del cambio (snapshot).

### Google (verificado en la documentación oficial)
- Google tiene clases separadas por tipo (`LoyaltyClass`/`LoyaltyObject`, `GiftCardClass`/`GiftCardObject`, `OfferClass`, `GenericClass`) y cada objeto debe referenciar una clase **del mismo tipo** ya aprobada. Fuentes: [Passes Classes and Objects](https://developers.google.com/wallet/retail/gift-cards/overview/how-classes-objects-work), [GiftCardObject](https://developers.google.com/wallet/reference/rest/v1/giftcardobject).
- `GiftCardObject` pide `cardNumber` (obligatorio), admite `pin`, `balance` (Money) y `balanceUpdateTime`.
- **`LoyaltyObject.loyaltyPoints.balance` admite `money`** (además de `string`, `int`, `double`), y también `secondaryLoyaltyPoints`. Por eso un saldo en pesos se puede mostrar en la `LoyaltyClass` que ya usamos. Fuente: [LoyaltyObject](https://developers.google.com/wallet/reference/rest/v1/loyaltyobject). Límite recomendado del balance: 7 caracteres, la etiqueta 9 (un saldo como "$1,250.50" tiene 9: se muestra sin centavos cuando son 00 y se acorta en miles; caso a probar en dispositivo).
- **Aprobación de Google (corrección a lo que se asumía):** según la documentación, el acceso de publicación se pide **por cuenta emisora (Issuer)**, no por tipo de pase: mientras el Issuer está en modo demo solo se emiten pases a cuentas de prueba y los pases llevan "[TEST ONLY]"; con el acceso aprobado se quita. Las páginas de "solicitar acceso" de loyalty, gift cards y offers son el mismo procedimiento. Fuente: [Requesting publishing access](https://developers.google.com/wallet/retail/gift-cards/test-and-go-live/request-publishing-access). Además cada clase tiene `reviewStatus` y la plataforma la pasa a `approved` automáticamente (la clase de lealtad ya funciona así en el código: `reviewStatus: 'UNDER_REVIEW'`). Fuente: [LoyaltyClass](https://developers.google.com/wallet/reference/rest/v1/loyaltyclass).
  **No encontré en la documentación** que usar `GiftCardClass` u `OfferClass` pida una aprobación distinta a la del Issuer. Tampoco puedo descartarlo (Google puede revisar caso por caso); **no verificado en la práctica**. El Issuer de producción debe tener acceso de publicación (pendiente de la Fase 0 de `loyalty-wallet.md`): acción del dueño, no del código.
- **Propuesta:** `LoyaltyClass` para todos los tipos. Cero clases nuevas, cero riesgo de aprobación, el saldo en pesos ya cabe en `loyaltyPoints.balance.money`, y Wallet/notificaciones/callbacks/reconcile siguen igual. `GiftCardClass` aportaría la presentación nativa de tarjeta de regalo (número, PIN) a cambio de otra clase, otro sync de clase y otro flujo de instalación; se deja como mejora (D1).
- Notificaciones: igual que hoy, `addMessage TEXT_AND_NOTIFY` con tope de 3/24 h por pase. Aviso de compra con cashback o gasto de saldo cuenta contra ese tope; si un cliente compra seguido, los avisos extra se degradan a `TEXT` (comportamiento ya existente).

### Contenido del pase por tipo

| Tipo | Apple (campos) | Google (`LoyaltyObject`) |
|------|----------------|--------------------------|
| stamps | sin cambio | sin cambio |
| cashback / gift | principal: "Saldo $X" (`currencyCode`); secundario: % de cashback o vigencia | `loyaltyPoints` = Saldo (money); texto con regla |
| coupon | principal: descripción de la oferta; auxiliar: usos disponibles y vigencia | `loyaltyPoints` = usos; texto con la oferta |
| discount | principal: "10 % de descuento" | `loyaltyPoints` = "10 %" (string) |

QR: el mismo `member_code`. El nombre del cliente, colores y logo salen de `resolveProgramPassData` (**no se cambia branding ni logo**; coordinar con la sesión del logo si ambas tocan `pass-builder.ts` o `PassPreview.tsx`).

## 6. Avisos, campañas y programas existentes

- **Avisos** (`earn`, `prize`, `redeem`, `birthday`, `inactive`): los textos por defecto dependen del tipo (`DEFAULT_NOTIFICATIONS` por tipo). Mapa: `earn` = "al comprar/acumular" (cashback), `redeem` = "al usar saldo/cupón", `prize` no aplica fuera de sellos (se oculta en el panel). Variables nuevas: `{saldo}`, `{monto}`, `{descuento}`. `{faltan}`, `{premio}`, `{progreso}` solo para sellos: en otros tipos el panel no las ofrece y `renderNotification` no las deja sin resolver (caería literal `{faltan}` en el celular). Cumpleaños y última visita funcionan en todos los tipos (`last_scan_at` se actualiza en cada movimiento).
- **Campañas:** sin cambio de mecanismo (por programa). El texto usa las mismas variables del tipo.
- **Programas de sellos existentes:** `card_type='stamps'` por default, sin tocar `points`, pases ni endpoints. Pruebas de regresión: `scan`, `redeem`, `adjust`, POS (`pos.ts` con sus mocks) y snapshots de `pass.json`/payload de Google de una tarjeta de sellos antes y después.
- **Multi-programa:** una tarjeta pertenece a un programa y un cliente puede tener varias (una de sellos y una de regalo = dos pases). La regla comercial vigente (más de un programa requiere el add-on `loyaltyMultiProgram`) no cambia (D6).
- **Seguridad de tenant:** todas las consultas con `tenant_id` y el tenant de `authenticate()`; pruebas de "tarjeta de otra tienda" por cada operación (no hay RLS).

## 7. CASOS ESPECIALES

Regla del dueño: listados antes de proponer. Marcados con su resolución.

**Dinero y saldo**
1. Saldo negativo: imposible (bloqueo + `WHERE` + `CHECK`). Sin saldo suficiente: 409 y nada se mueve.
2. Dos cajeros a la vez sobre la misma tarjeta: `FOR UPDATE` los serializa; el segundo ve el saldo ya descontado. Prueba con dos peticiones simultáneas que juntas excedan el saldo: solo una pasa.
3. Doble toque / reintento por red: `request_id` único; devuelve el primer resultado. Si el reintento llega con el mismo `requestId` pero otro monto, se responde 409 (no se aplica en silencio).
4. Operación de dos filas (`spend` + `cashback`): una sola transacción; el `request_id` está en la primera; el reintento reconstruye ambas.
5. Redondeo: `floor` a centavo, en el servidor; las pruebas incluyen $0.01, $0.99 con 5 % (= 0) y montos con 3 decimales (rechazados).
6. Errores de captura (200 por 2000): confirmación con monto y resultado, tope `maxOperationCents`, `performedBy` en el libro y reversa por un gerente.
7. Cambio de porcentaje con tarjetas ya acumuladas: no afecta lo ya acreditado.
8. Cashback sobre lo pagado con saldo: no se acredita (4.2.4); evita saldo infinito.
9. Cashback inmediato vs diferido y devoluciones de la compra después de gastar el cashback: D7; la reversa nunca deja saldo negativo.
10. Saldo en el pase desactualizado: el pase se reemite tras cada movimiento (`sendCardUpdate`); el escáner siempre lee el saldo del servidor, nunca el del pase. Un saldo viejo en el celular no permite gastar de más.
11. Pantalla de Google con saldo de más de 7 caracteres: formato corto (ver 5).
12. Moneda: solo MXN en v1 (`currencyCode` fijo); otra moneda sería otra decisión.

**Control interno**
13. Cajero que acredita cashback inflado o regala saldo: topes, libro con `performedBy`, `audit_log`, reporte por cajero (G18, fase posterior); la carga de saldo requiere `loyalty.manage` (D4).
14. QR como valor al portador: una captura de pantalla del QR permite gastar saldo en caja. Mitigaciones v1: solo con QR leído por el cajero, topes por operación, bloqueo inmediato por el panel, aviso al celular en cada gasto. PIN o código por tarjeta queda como mejora si se detecta abuso.
15. Fuerza bruta del `member_code` (8 caracteres): las rutas exigen sesión de cajero; se agrega límite de intentos fallidos por usuario en `operate` (se reutiliza el limitador de Fastify que ya usan otras rutas, a confirmar en el código al construir).
16. Cuenta de caja: **una carga de tarjeta de regalo cobrada en efectivo no está en la sesión de caja** y un pago con saldo registrado como venta en efectivo la sobrestima. Con el POS fuera de alcance, el arqueo y los reportes de ventas **no se enteran** de saldo cargado ni gastado. Es la limitación más seria; D5.
17. Contable y fiscal: el saldo sin usar es un pasivo del negocio y la carga no es ingreso hasta consumirse; el tratamiento fiscal (CFDI de la carga/consumo, IVA) **no está verificado**: consultarlo con el contador antes de vender saldo.

**Cupón**
18. Un solo uso: `uses_left > 0` con `FOR UPDATE` + `request_id`; dos cajeros a la vez: uno canjea, el otro recibe "ya usado".
19. Cupón vencido: se rechaza al escanear (mensaje "Cupón vencido el …"), el pase queda `voided`/expirado.
20. Alta masiva con correos falsos para obtener muchos cupones: una por correo y por celular, `maxCards`, y el cupón se inscribe como los sellos (sin QR compartido distinto). El límite por celular solo sirve si el celular se captura; no es una defensa fuerte; si es problema, `enrollment: 'staff'`.
21. Cupón reclamado y programa pausado/desactivado: igual que hoy, "Programa inactivo".

**Tarjetas anuladas/bloqueadas**
22. Ver 4.5. Una tarjeta de regalo bloqueada por sospecha de fraude conserva el saldo; al desbloquear sigue todo.
23. Cliente bloqueado no puede re-inscribirse (regla actual `duplicateAction` = rechazar). Se mantiene.

**Ley (México)**
24. Vencimiento del saldo de una tarjeta de regalo: ver D2. Resumen de lo verificado: la LFPC (texto vigente en `diputados.gob.mx`, última reforma DOF 12-12-2025) **no tiene un artículo específico sobre tarjetas de regalo ni monederos** (busqué "monedero", "tarjeta de regalo", "vales", "prepago", "certificados de regalo" en el texto completo y no aparece). Aplican reglas generales: el proveedor debe informar y **respetar** plazos, fechas y condiciones ofrecidas (art. 7), la información debe ser veraz y clara (art. 32), las disposiciones son irrenunciables (art. 1), y en contratos de adhesión no valen las cláusulas que permitan modificar unilateralmente el contenido o sustraerse de obligaciones (art. 90, fr. I). No encontré una fuente oficial que permita ni prohíba expresamente que venza el saldo; **no es una conclusión jurídica**: hay que confirmarlo con un abogado o con Profeco antes de activar vencimiento en regalo.
   Fuente: [LFPC, Cámara de Diputados](https://www.diputados.gob.mx/LeyesBiblio/pdf/LFPC.pdf).
25. Posible regulación financiera (saldo prepagado "abierto" o transferible a terceros) y fondos de pago electrónico: **no verificado**. La tarjeta de esta propuesta es de circuito cerrado (solo para consumir en la misma tienda, sin retiro ni transferencia); si el negocio quiere reembolsos en efectivo o canje en otros comercios, hay que revisarlo con un abogado.

**Migración de WonCards**
26. Xalli solo usaba sellos (ya migrado con `import-cards.ts`). Otras tiendas con cashback/regalo/descuento: el análisis indica que la exportación de WonCards solo trae datos de contacto; **no está verificado** que incluya saldos. Se importa con una columna `saldo` y un movimiento `adjust` "Saldo inicial migrado", y el negocio reconcilia contra su sistema anterior. Los pases de WonCards no se pueden actualizar desde aquí; el cliente instala el nuevo.

**Android / iPhone**
27. iPhone: se registra al instalar, el saldo se actualiza por push; el aviso discreto llega con el `changeMessage` (patrón del contador). Android: depende de la regla de envío de `install-state` y del tope 3/24 h; el saldo se actualiza aunque no haya aviso.
28. Cliente sin teléfono o con la tarjeta no instalada: puede gastar con el QR impreso/de la página de entrega; la búsqueda por celular nunca gasta.
29. Expiración en el pase: Apple `expirationDate`, Google `validTimeInterval`/`state`. Un pase de regalo con saldo no se marca vencido salvo que el negocio haya activado vencimiento.

**POS**
30. **C1 (resuelto: no se toca el POS).** `lib/loyalty/pos.ts` llama `addStamp` a cualquier tarjeta activa, sin revisar el tipo. Si un cajero liga una tarjeta de regalo/cupón/cashback/descuento a una venta del POS, esa tarjeta recibe un "sello" sin sentido: `points`, `total_visits`, `last_scan_at` y una fila `earn` en el libro. **No mueve dinero ni usos** (el saldo está en `balance_cents` y los usos en `uses_left`) y la venta no falla. En mi código el constructor del pase de esos tipos ignora ese `earn` (sin aviso de visita). Queda como **limitación conocida a corregir cuando se integre lealtad de tipos con el POS** (esa fase pondrá la guarda de tipo en `pos.ts`/`pos-loyalty.ts`). Se avisa al integrador en el resumen de entrega.
31. Lo que dejamos preparado sin cerrar puertas: las funciones de dinero aceptan `saleId?` y `at`, y el libro ya tiene `sale_id`, para que una fase futura de POS acumule cashback o cobre con saldo con el mismo código.

## 8. Partes (cada una con pruebas unitarias, e2e en Compose y navegador con la imagen de producción)

1. **Base común + regalo.** Migraciones (0041 enum, 0042 columnas), Zod, `movements.ts` (dinero), `operate`/`scan`, programa con tipo (crear, editar reglas, tipo inmutable), pase Apple/Google de saldo, escáner con monto + `ConfirmDialog`, vender y recargar regalo, reversa, anular con saldo, borrado bloqueado, snapshots de sellos. Es la parte grande; el resto reutiliza su infraestructura.
2. **Cashback.** Acumular, gastar y combinar; avisos.
3. **Cupón.** Canje de un uso, vigencia, tope, pase.
4. **Descuento.** Pase y pantalla del escáner, registro de uso.
5. **Vencimiento y aviso previo** (solo si D2 lo activa) y job `expire`.
6. ~~Importación con `saldo`~~: fuera de alcance (no hace falta migrar saldos de WonCards, 2026-12-07).

## 9. Decisiones que necesito de Fernando

| # | Pregunta | Opciones | Recomendación |
|---|----------|----------|---------------|
| D1 | Estilo de pase | A) `storeCard` (Apple) y `LoyaltyClass` (Google) para todos. B) `coupon` (Apple) y `OfferClass` (Google) para cupón y `GiftCardClass` para regalo. | **A.** Un solo constructor y cero clases nuevas en Google; B se puede hacer después por tipo. |
| D2 | Vencimiento del saldo de regalo/cashback | A) Sin vencimiento. B) Opcional por programa con el negocio avisando los términos. C) Obligatorio. | **A por defecto, B disponible** (parte 5) tras confirmar con abogado; no encontré regla expresa (caso 24). |
| D3 | ¿Puedo tocar `pos.ts` y `pos-loyalty.ts` para una guarda de tipo (caso C1)? | A) Sí, 1 línea en cada archivo con prueba. B) No: queda restringido a que Xalli no emita otros tipos al POS. | **A**, es lo único seguro con Point en producción. |
| D4 | ¿Quién carga saldo (vender/recargar regalo) y revierte? | A) Solo `loyalty.manage` (admin/gerente), sin permiso nuevo. B) Permiso nuevo `loyalty.load` asignable al cajero (migración de roles como la 0034). C) Cualquiera con `loyalty.scan`. | **A** (menos mantenimiento, cierra el fraude de "cargar sin cobrar"). |
| D5 | Dinero fuera del arqueo de caja y de ventas (caso 16) | A) Aceptarlo en v1 y mostrar aviso en el panel. B) No lanzar regalo/cashback hasta tener método de pago "saldo" en el POS. | **A** con el aviso, solo si ninguna tienda lo usa de verdad aún; si Xalli lo va a usar ya, B. ¿Quién lo usaría primero? |
| D6 | Reglas comerciales | A) Mantener (más de un programa = add-on `loyaltyMultiProgram`). B) Los tipos nuevos no cuentan como "otro programa". | **A.** Es decisión comercial tuya. |
| D7 | Cashback disponible | A) Inmediato. B) Al día siguiente (ventana de devoluciones). | **A** en v1; el libro permite B después. |
| D8 | Topes por operación (por defecto, editables por programa) | $5,000.00 regalo, $2,000.00 cashback; confirmación siempre antes de gastar. | Esos valores. |
| D9 | Tarjeta de regalo sin correo | A) Se permite, se entrega con el QR/enlace (sin recuperación por correo). B) Correo obligatorio. | **A con correo opcional** y aviso "sin correo no se puede recuperar". |
| D10 | Orden de partes (sección 8) y alcance de v1 (¿todas las partes?) | Confirmar o cambiar. | El orden propuesto. |

Hasta que respondas no escribo código.

## 10. Decisiones tomadas (2026-12-06)

D1 `storeCard` + `LoyaltyClass` para todos. D2 vencimiento opcional, default sin vencimiento, editable con advertencia (4.6). D3 **no se toca el POS** (caso 30). D4 solo `loyalty.manage` carga y revierte. D5 el dinero de regalo/cashback queda fuera del arqueo y de ventas en esta fase: aviso fijo en el panel de esos programas, sin cambios en caja. D6 sin cambio (add-on sobre lealtad). D7 cashback inmediato. D8 topes $5,000 regalo y $2,000 cashback. D9 regalo sin correo permitido. D10 orden de partes de la sección 8.

P1 la recarga renueva la vigencia de toda la tarjeta. P2 diseño de 4.6 (mínimo hoy + 30 días con aviso a los pases; botón rojo para saltarlo bajo responsabilidad del negocio). Formatos de uso: solo POS, solo lealtad, lealtad + POS; esta fase es solo lealtad y lo pendiente del POS está en `TECH_DEBT.md`.

**Decisiones del 2026-12-07 (revisión de integración):**
- **D11.** Programa de regalo o cashback desactivado: el saldo se sigue gastando y los movimientos se pueden revertir. Desactivar solo
  detiene ventas y recargas de regalo, registros y cashback nuevo. El saldo sigue venciendo con su regla. La tarjeta se escanea en modo
  "solo usar saldo". Cupón y descuento desactivados: sin cambio ("Programa inactivo").
- **D12.** Ajuste positivo (`/balance-adjust`) en una tarjeta con fecha vencida: se rechaza sin mover nada. Regalo: "Esta tarjeta
  venció el {fecha}. Para darle saldo usa Recargar." Cashback: "Esta tarjeta venció el {fecha}. El saldo vuelve con su siguiente
  compra." La recarga sigue renovando la fecha (P1). Ajustes negativos y anulación: sin cambio.
- **D13.** Límite de códigos que no existen en la tienda, por cajero, en `/scan` y `/operate`: más de 20 en cualquier tramo de 10
  minutos bloquea a ese cajero 10 minutos (429, "Demasiados códigos no válidos. Espera unos minutos e intenta de nuevo.", con
  `Retry-After`). Detalles acordados el mismo día:
  - Contador en Redis (el `redis-v2` ya desplegado), compartido por todas las réplicas. Si Redis no responde, no se bloquea y se
    registra en el log (una línea por minuto).
  - Solo cuentan los códigos con formato válido. Un UUID de tarjeta (búsqueda por celular, pases viejos) no cuenta y no se bloquea.
  - Durante el bloqueo se rechaza todo lo que llega por código, válido o no. Si los válidos pasaran, la respuesta diría cuáles existen.
  - Un código válido no reinicia la cuenta. Nadie lo desbloquea antes. Otros usuarios no se afectan. Una fila de `audit_log`
    (`loyalty_code_lockout`) al empezar el bloqueo.
  - El límite por IP actual se queda.
  - El escáner del POS (`/api/admin/pos/loyalty/scan`) queda fuera, por decisión del dueño: riesgo aceptado. Los códigos tienen
    32^8 ≈ 1.1 billones de combinaciones.
- **D14.** Los tipos nuevos son UN add-on por tienda (`config.modules.loyaltyCardTypes`), activado en `/platform` y dependiente de
  lealtad. Hay dos add-ons sobre lealtad:

  | Add-ons | Programas permitidos |
  |---|---|
  | ninguno | un programa de sellos |
  | solo múltiples programas | varios de sellos |
  | solo tipos de tarjeta | uno de cada tipo |
  | los dos | los que quieran de cualquier tipo |

  Si se quita el add-on con programas existentes, sigue lo mismo que en D11: se usa el saldo y los cupones y descuentos vigentes, y se
  puede editar, desactivar, anular, revertir, ajustar y aplicar o cancelar vencimientos. Se bloquea reactivar, crear programas, vender,
  recargar, entregar descuentos, el registro público y el cashback. La recuperación de la tarjeta por correo sigue funcionando.
- **D15.** Fiscal: sin contador; la tarjeta de regalo la habilita el add-on. Sin cambio de código; el aviso de D5 se queda.
- **D16.** Vencimiento: el aviso legal actual basta; sin bloqueo extra en producción.

## 11. Parte 1 construida (2026-12-06)

Hecho: migraciones 0041 (valores del enum) y 0042 (columnas), tipo de programa (se elige al crear y no cambia: más estricto que
"mientras no haya tarjetas"), libro con dinero, `movements.ts` (`loadBalance`, `spendBalance`, `adjustBalance`, `reverseMovement`),
rutas en `routes/loyalty-balance.ts`, escaneo de solo lectura para tipos distintos de sellos, vender/recargar/ajustar/revertir/anular con
saldo, borrado bloqueado, pases Apple y Google con saldo, avisos por tipo, pantallas del panel y del escáner.
Solo `stamps` y `gift` se pueden crear (`IMPLEMENTED_CARD_TYPES`); la base de datos ya acepta los cinco. Columnas `uses_left` y `expires_at`
ya existen pero ninguna parte las usa todavía (cupón, descuento y vencimiento).
Ajuste respecto al diseño: la operación de gasto no usa `purchase_cents` ni `parent_tx_id` (llegan con cashback, parte 2).

## 12. Parte 2 construida: cashback (2026-12-07)

- Programa `cashback`: `typeConfig = { percentBp (obligatorio, 1..10000), minPurchaseCents (0), maxOperationCents ($2,000.00) }`. Registro
  público como sellos (la página dice "Gana N % de cashback"), tarjeta empieza en $0 sin puntos.
- Escáner: `operate` con `op: 'purchase'`, total de la compra y `useBalance` opcional. Una transacción, hasta dos movimientos: `spend`
  (lleva el `requestId`) y `cashback` (`parent_tx_id` = el `spend`), ambos con `purchase_cents`. Sin saldo usado, el `cashback` lleva la clave.
- Reglas: cashback = `floor((compra − saldo usado) × %)`, solo si esa parte llega al mínimo. Nunca se gana cashback sobre saldo. Saldo usado
  ≤ saldo y ≤ compra. Compra sin saldo que no genera cashback: 409 (no se escribe un movimiento en 0).
- Idempotencia: con la tarjeta bloqueada, si el `requestId` ya existe se responde con el primer resultado ANTES de revisar el saldo (si no,
  un reintento concurrente de un cobro que ya se hizo fallaba con "saldo insuficiente"). Mismo arreglo aplicado a recargas de regalo.
- Compra repetida: el escaneo trae el último movimiento de dinero de los últimos 10 min y el escáner lo avisa antes de registrar.
- Pase: saldo en el principal y "CASHBACK: N % de tus compras" (Apple, campo secundario fijo; Google, módulo de texto). Cambiar el % re-emite
  los pases del programa, sin aviso.
- Reversa: un `cashback` se revierte como una carga (solo lo que queda de saldo). Recargar no aplica a cashback (409).
- Las dos filas de una operación usan `clock_timestamp()` para que el historial las muestre en orden.

## 13. Parte 3 construida: cupón (2026-12-07)

- Programa `coupon`: `typeConfig = { description (1..60, obligatoria), uses (1..10, default 1), validity: none | days N | until YYYY-MM-DD,
  maxCards (null = sin tope) }`. Registro público; la tarjeta nace con `uses_left = uses` y `expires_at` calculado al emitir (fin del día en
  `BUSINESS_TIMEZONE`). Cambiar usos o vigencia solo aplica a cupones nuevos (los datos viven en la tarjeta, como en P2).
- Tope: el registro bloquea la fila del programa (`FOR UPDATE`), cuenta las tarjetas no anuladas e inserta en la misma transacción. Una
  tarjeta anulada libera su lugar. Promoción vencida (`until` pasado) o agotada: la página pública lo dice y no muestra el formulario; el
  POST responde 409. Un correo o celular repetido recibe el enlace de recuperación (regla de siempre), no un segundo cupón.
- Uso: `operate` con `op: 'coupon'`, solo con QR, tarjeta bloqueada, `requestId`; `redeemCoupon` en `movements.ts` (`UPDATE ... WHERE
  uses_left > 0` como segunda defensa). Movimiento `coupon_use` con `points = -1` y `balance_after = usos restantes` (los puntos de la
  tarjeta no se tocan). "Devolver uso" (`reverseCouponUse`, `loyalty.manage`, una vez, no si ya venció).
- Pase: Apple, la oferta en el principal, USOS solo si son varios, VENCE y `expirationDate` nativo; usado = `voided`. Google, Usos en el
  lugar de los puntos, oferta y vencimiento en módulos de texto, `validTimeInterval.end`; usado = `EXPIRED`. Sin valores de relleno.
- Avisos: solo "Al usar el cupón" (más cumpleaños y última visita). Variables `{cupon}`, `{usos}`, `{vence}`. El recordatorio de última
  visita no se manda a cupones usados o vencidos.
- `ENROLL_IP_LIMIT_MAX` (variable de entorno, default 60 = igual que antes) solo se sube en el `docker-compose.yml` local para que una
  corrida e2e no choque con el límite. El cluster no lo define.

## 14. Parte 4 construida: descuento permanente (2026-12-07)

- Programa `discount`: `typeConfig = { percentBp (obligatorio, 1..10000), conditions (opcional, 60), validity (la misma del cupón:
  `validitySchema`), enrollment: public | staff }`. La vigencia vive en la tarjeta (`expires_at`, fijada al emitir).
- `enrollment: 'staff'`: el programa no aparece en la página pública ni acepta registros; las tarjetas se entregan desde Tarjetas →
  «Entregar tarjeta de descuento» (`POST /api/admin/loyalty/discount-cards`, `loyalty.manage`): nombre obligatorio, correo y celular
  opcionales, una tarjeta por correo y por celular en el programa, una por `requestId` (fila del libro «Tarjeta de descuento entregada»,
  tipo `adjust`, 0 puntos). Al terminar abre «Entregar tarjeta» (QR de un uso, se reutiliza).
- Uso: `operate` con `op: 'discount'`, solo con QR, `requestId`, sin límite diario. El cajero aplica el descuento en la cuenta; aquí queda
  registrado. Con el total opcional: `discount_use` guarda `purchase_cents` y `amount_cents` = el descuento dado (hacia abajo).
  **En `discount_use`, `amount_cents` no es saldo** (`balance_after_cents` queda null y `balance_cents` no se toca). Vencido: 409 «No lo apliques».
- Pase: Apple, DESCUENTO en el principal, APLICA y VENCE solo si existen, `expirationDate`. Google, «Descuento» en el lugar de los puntos,
  módulos de texto y `validTimeInterval`. Cambiar el % o la condición re-emite los pases del programa, sin aviso (mismo trato que el
  % de cashback; se agregó también para la oferta del cupón, que antes no re-emitía).
- Avisos: «Al registrar un uso» (apagado por defecto), cumpleaños y última visita (no a descuentos vencidos). Variables `{descuento}`, `{vence}`.
- `OPERATE_IP_LIMIT_MAX` (default 120, igual que antes) solo se sube en el `docker-compose.yml` local, como `ENROLL_IP_LIMIT_MAX`.

## 15. Parte 5 construida: vencimiento del saldo (2026-12-07)

- Regla por programa (regalo y cashback): `typeConfig.expiresMonths` (null = no vence, el default; 1..120 meses después de la última
  carga). Toda entrada de dinero (venta, recarga, cashback) renueva la fecha de toda la tarjeta (P1). Sin regla: la carga conserva la
  fecha de la tarjeta, salvo una ya pasada, que se quita (el dinero nuevo no vence).
- Activar o acortar la regla con tarjetas con saldo: el servidor responde 409 `code: 'EXPIRY_CONFIRMATION'` y el panel muestra el
  `ConfirmDialog` rojo con la advertencia legal; solo se guarda con `confirmExpiryChange: true`. Alargarla o quitarla no pregunta.
- Vencer: `expireIfDue` en `movements.ts` (movimiento `expire`, sin usuario; auditoría cuando lo dispara la operación de alguien). Toda
  operación de dinero la llama primero con la tarjeta bloqueada, así un saldo viejo nunca se gasta ni se revive con una carga, y la
  pasada periódica (`balance-expiry.ts`, en el mismo tick del worker que los avisos) vence las tarjetas que nadie usa. Gastar o revertir
  con la fecha pasada: 409. Comprar con cashback sin usar saldo sí se puede (el saldo viejo vence primero; el cashback nuevo renueva).
- Aplicar a tarjetas ya entregadas (P2): `GET|POST /api/admin/loyalty/programs/:id/expiry` (vista previa, lista, aplicar) y `.../cancel`.
  Solo tarjetas con saldo, activas o bloqueadas, sin fecha anterior. Mínimo hoy + 30 días; bajo responsabilidad (`ENTIENDO`) desde
  mañana, nunca hoy. Programa bloqueado al aplicar; un doble clic responde con la primera aplicación (auditoría). Cada cliente afectado
  recibe un aviso por la cola de avisos programados (no por campaña, que llegaría también a tarjetas en $0); cancelar manda otro.
- Aviso previo: `notifications.expiring` (encendido por defecto en tarjetas de saldo, 7 días antes, `{saldo}`, `{vence}`), una vez por
  tarjeta y fecha de vencimiento.
- Pase: «VENCE» como texto mientras haya saldo y la fecha no haya pasado. **Sin** `expirationDate` / `validTimeInterval`: el saldo se
  puede renovar y el pase no debe irse a "vencidos" y volver.
- Migración 0043: el `CHECK` de `loyalty_notice_log.kind` acepta `expiring`, `expiry_applied`, `expiry_cancelled`.

## 16. Entrega para la sesión integradora (2026-12-07)

Rama `feat/loyalty-card-types` (worktree `/Users/fernando/Code/storehub-tipos`), al día con `origin/main` (incluye logo y `a7ea123`).
Sin push. Un commit por parte, archivos agregados por nombre.

**Migraciones** (a mano, idempotentes, corridas dos veces en Compose): 0041 (valores del enum `loyalty_tx_type`, archivo propio), 0042
(columnas nuevas con default o null), 0043 (`CHECK` de tipos de aviso). Consultas para producción antes de desplegar, todas deben dar 0:
`select count(*) from loyalty_programs where card_type <> 'stamps'` (después de 0042) y
`select count(*) from loyalty_notice_log where kind not in ('birthday', 'inactive')` (antes de 0043).

**Lo que toca fuera de lealtad:** `lib/rate-limits.ts` (`GENERAL_IP_LIMIT_MAX`, `ENROLL_IP_LIMIT_MAX`, `OPERATE_IP_LIMIT_MAX`, mismos
valores por defecto que antes (600/min, 60/h, 120/min); solo `docker-compose.yml` local los sube para la suite e2e; el cluster no los define), `docker-compose.yml`, `server.ts` (registra
`routes/loyalty-balance.ts`), `worker.ts` y `scripts/notices-tick.ts` (llaman la pasada de vencimiento). **No se tocó** `sales.ts`,
`point.ts`, `pos*.ts` ni la página del POS (lo pendiente para lealtad + POS está en `TECH_DEBT.md`).

**Quién usa lo que cambió (revisado):** escáner de Lealtad (`/scan`, `/operate`), panel (programas, tarjetas, detalle, campañas, avisos),
páginas públicas (registro, cartel QR, recuperación, «Entregar tarjeta»), web service de Apple y PATCH de Google (`pass-builder`,
`apple-pass`, `google-pass`), worker (campañas, avisos programados, re-emisión de programa, vencimiento), POS (`pos.ts` sigue llamando
`addStamp`, que no cambió; una tarjeta de otro tipo ligada a una venta recibe un sello sin efecto y sin aviso: ver TECH_DEBT).

**Verificado (Docker Compose con imagen de producción de API, worker y web):**
- `npx tsc --noEmit` (API, e2e, web), `pnpm --filter @storehub/api test`, `pnpm --filter @storehub/web test`, build de la web.
- `pnpm e2e` completo en verde, con 6 archivos nuevos (`loyalty-gift|cashback|coupon|discount|expiry.e2e.test.ts`): dinero en centavos,
  saldo nunca negativo, misma clave enviada varias veces a la vez, dos cajeros a la vez, otra tienda, tipos cruzados, reversas,
  anular/borrar, tope de cupones con registros simultáneos, avisos programados con el worker. Para las piezas críticas se quitó el
  código a propósito y las pruebas fallaron.
- Pase de sellos idéntico a `main` (Google 256 combinaciones, Apple 128, con certificado de prueba).
- Navegador: `node scripts/browser-loyalty-card-types.mjs` (puppeteer-core + Chrome, imagen de producción de la web detrás de un
  proxy local que imita el ingress): sesión admin, cada sección recargada sin quedarse en «Cargando...», salir y entrar como cajero con
  la API lenta, permisos del cajero, celular con cámara simulada leyendo el QR para los cinco tipos, botones ≥ 40 px, ningún
  `alert`/`confirm` nativo. Crea su propia tienda y la borra.

**No verificado:** Apple Wallet y Google Wallet reales (avisos, pase inválido, vencimiento nativo del cupón y del descuento, cómo se ve
un saldo largo en Google); Mercado Pago no aplica. Fiscal (CFDI/IVA de la carga de regalo) y legal (vencimiento) siguen como consulta
del negocio.

**Supuestos sobre producción:** ningún programa es de otro tipo hoy (Xalli solo sellos); los enlaces viejos de registro sin `program`
siguen llevando al programa de sellos aunque se agregue uno de regalo (probado); una tienda necesita el add-on multi-programa para
tener un programa de otro tipo junto al de sellos.

**Por qué los límites configurables:** con las 6 suites nuevas, una corrida completa de `pnpm e2e` (todo desde localhost) pasaba de
600 peticiones por minuto y Point/ventas respondían 429 según el orden de los archivos (Point no falla: sola pasa siempre). Se
comprobó en el log de la API (429 en `/api/admin/point/charge` y `/api/admin/sales`). Con los tres valores subidos en Compose, la
suite completa pasó 3 veces seguidas (244/244).

**Notas para integrar:** `apps/web/tsconfig.tsbuildinfo` está versionado y `tsc` lo modifica (se restauró en cada commit). Dos
corridas e2e seguidas chocan con el límite de inicio de sesión por IP (ya existía): reiniciar la API entre corridas. Las migraciones
se renumeraron el 2026-12-07 a 0041–0044 porque `main` agregó `0040_loyalty_demo_cards` (ya en producción en v0.53.0); los `when` van después del suyo (1796470000000), como exige `migrations-journal.test.ts`.

## 17. Correcciones de la revisión de integración y D11–D14 (2026-12-07)

Commits en la rama: `fix(loyalty): correcciones de la revisión de integración (puntos 1-7, D11, D12)` y
`feat(loyalty): add-on de tipos de tarjeta (D14) y límite de códigos no válidos (D13)`.

- **Punto 1.** Compra con saldo + cashback en un savepoint: si el cashback falla se deshace también el gasto; el reintento no responde 200.
- **Punto 2.** Migración **0044** (`loyalty_expiry_applications` y `loyalty_expiry_application_cards`, tablas nuevas, sin
  restricciones sobre datos existentes: no hay consulta previa en producción). Cancelar solo restaura las tarjetas de esa aplicación
  que aún tienen su fecha. Una fecha nunca aplicada se rechaza.
- **Punto 3.** El reintento de aplicar encola los avisos que falten. Los avisos de vencimiento van en una cola propia
  (`loyalty-expiry-notice-send`), con el id del aviso como id del trabajo.
- **Punto 4.** El pase se reemite cuando una operación rechazada venció un saldo (gasto, compra, reversa, recarga, ajuste). En anular,
  el caso no se puede dar hoy porque el vencimiento deja el saldo en 0. Queda como protección.
- **Punto 5.** La pasada de vencimiento tiene try/catch por tarjeta. Los avisos de cumpleaños e inactividad no dependen de ella.
- **Punto 6.** Fechas de calendario reales ("2027-02-31" se rechaza antes de llegar a PostgreSQL).
- **Punto 7.** Una clave repetida en otra tarjeta responde 409 sin datos de la otra tarjeta.

**Fuera de lealtad:**
- `lib/redis.ts` (nuevo, primer uso de `REDIS_URL`, que ya llega al API en staging y prod) y `server.ts`, que conecta y cierra Redis.
- `routes/platform.ts` y `/platform` (casilla "Tipos de tarjeta").
- Filtro `loyalty_code_lockout` en Auditoría.
- `e2e/client.ts`, que ahora devuelve los headers.
- Al rebasar sobre `main` (demo de la landing):
  - `lib/loyalty/create-card.ts` (`insertCard`, compartido con la demo) acepta una revisión opcional dentro de la misma
    transacción. El registro de cupones la usa para bloquear el programa y contar el tope, así que sigue habiendo una sola
    forma de crear una tarjeta.
  - En `pass-builder.ts` y `google-pass.ts` quedaron los dos lados: la tarjeta de demo vencida sin datos del cliente, y los
    datos de cupón, descuento y saldo.

**Despliegue (para la sesión integradora):**
- **Volver a la imagen anterior no es seguro en cuanto una tienda tiene un programa de otro tipo.** La versión vieja suma sellos a
  tarjetas de regalo, acepta registros en programas de regalo y edita puntos. Con D14 eso solo pasa después de activar el add-on en
  una tienda. Antes de eso, volver atrás es seguro (Xalli solo tiene sellos).
- **Worker en despliegue gradual:** los Deployments de api y web usan RollingUpdate (maxSurge 1, maxUnavailable 0,
  `infra/applications/storehub/kubernetes/index.ts`). El worker no define estrategia: usa el RollingUpdate por defecto de Kubernetes,
  con `workerReplicas` 1. Un worker viejo y uno nuevo pueden convivir unos segundos. Los avisos `expiry_applied` y `expiry_cancelled`
  van por una cola que el worker viejo no escucha, así que no los marca como fallidos. **No hace falta cambiar infra.**
- **Redis:** si `redis-v2` no está sano en producción, D13 no bloquea (falla abierto) y el resto funciona igual. Vale la pena mirar el
  log `invalid-code limit skipped` tras desplegar.
- **Migración 0044:** solo crea tablas, es idempotente y se corrió dos veces en Compose.

**Verificado (Compose, imagen de producción de API, worker y web):**
- tsc del API; unitarios del API 519/519 (incluye `loyalty-addons.test.ts`); unitarios de la web 65/65; build de la web.
- e2e completo 265/265, con `loyalty-review`, `loyalty-addons` y `loyalty-code-guard` nuevos.
- Navegador 38/38, con la sección nueva del add-on retirado: `/platform`, panel del administrador y escáner del cajero.
- Cada corrección se quitó a propósito y su prueba falló (puntos 1–7, D11, D12 y cada regla de D13 y D14). Esa revisión encontró una
  carrera en D13: dos códigos no válidos al mismo tiempo al empezar el bloqueo. Quedó corregida dentro del script de Redis.
- Redis detenido: 25 códigos no válidos respondieron 404 sin bloquear.

**No verificado:**
- Redis real del cluster (contraseña y red de `redis-v2` en producción).
- Apple Wallet y Google Wallet reales.
- Varias réplicas del API a la vez: en Compose hay una. El contador está en Redis y el script es atómico, pero no se probó con dos
  procesos.

**Supuestos sobre producción:**
- Ninguna tienda tiene `loyaltyCardTypes` hoy: el campo es nuevo.
- Ningún programa es de otro tipo.
- `REDIS_URL` del secret apunta a `redis-v2` con su contraseña (`infra/applications/storehub/index.ts:52`).
- Un cajero normal no escanea más de 20 códigos inexistentes en 10 minutos. La prueba "100 escaneos válidos + 20 no válidos no
  bloquean" lo cubre.

## 18. Segunda revisión de integración (2026-12-08)

Rebasada sobre `origin/main` (448e4f6, v0.54.0).

- **PassPreview.** Se conservan las opciones `bare` y `platform`, el QR de `lib/sample-qr.ts` y el import por subpath. Los
  `data-testid` `pass-counter` y `pass-prizes` también van en las tarjetas de saldo, cupón y descuento.
  - `formatMoney`, `formatMoneyShort`, `formatPercentBp` e `isMoneyType` pasan a `packages/schemas/src/money.ts`, sin Zod.
    Tienen subpath `@storehub/schemas/money` en `exports` y se re-exportan desde el índice.
  - La landing no cambia con `next build`: `/` sigue en 7.39 kB y 110 kB First Load JS, igual que `main`.
- **Punto 1.** `/redeem` pasa por `guardCardCode` antes del replay.
- **Punto 2.** El periodo de los avisos `expiry_applied` y `expiry_cancelled` es el id de la aplicación. Aplicar de nuevo
  una fecha cancelada vuelve a avisar.
- **Punto 3.** Aplicar una fecha anterior con una posterior vigente responde 409: "Ya hay un vencimiento aplicado el
  {fecha}. Cancélalo primero."
  - 0044 suma `previous_application_id`.
  - Cancelar restaura `previous_expires_at` solo si la aplicación que la puso sigue vigente. Si no, sigue la cadena hacia
    atrás (CTE recursivo).
  - Con el 409 ese estado ya no se puede crear desde el API; la prueba lo arma por SQL.
- **Punto 4.** La pasada de avisos incluye los programas de regalo y cashback desactivados, solo para el aviso previo de
  vencimiento. Cumpleaños y "Te extrañamos" siguen solo en programas activos. Aplicar y cancelar ya avisaban en programas
  desactivados; ahora hay prueba.
- **Puntos 5 a 10.**
  - 5: inserts e IN-lists en lotes de 1,000. Probado con 22,000 tarjetas.
  - 6: `Retry-After` dice el TTL real cuando otro pedido empezó el bloqueo.
  - 7: `commandTimeout` de 300 ms.
  - 8: una línea `warn` si falta `REDIS_URL`.
  - 9: crear programa bloquea la fila del tenant, también el endpoint antiguo del primer programa.
  - 10: índices `loyalty_expiry_application_cards(card_id)` y `loyalty_expiry_applications(tenant_id)`.
- **Migración 0044.** Se modificó porque nunca se desplegó. Se probó el camino de producción en una base nueva: `main`
  hasta 0040 y luego la rama, dos veces. También se corrió el archivo dos veces a mano.
- **Caso abierto, para decidir.** Se aplica A (30 nov) y después B (31 dic, posterior, permitido). B no toca las tarjetas
  que ya vencen el 30 nov. Si después se cancela A, esas tarjetas quedan sin vencimiento en lugar de tomar el 31 dic de B.
