# Lealtad en el punto de venta (fase 2)

Estado: **diseño cerrado; listo para construir por partes (sección 7)**. Fecha: 2026-12-05.

## 1. Objetivo

Ligar cada venta con las tarjetas de lealtad de los clientes que compran, para:
- dar el sello cuando la venta se cierra (no al escanear);
- canjear el premio dentro de la venta, como un producto en $0;
- tener los datos para los reportes de la fase 3 (ingresos de clientes leales, costo de premios, por cajero).

El escáner de la sección Lealtad se queda como está: hay negocios que solo contratan lealtad, sin punto de venta.

## 2. Decisiones de Fernando (2026-12-05)

| # | Tema | Decisión |
|---|------|----------|
| D1 | Venta cancelada | Se regresa el sello. Si ese sello ya se usó en un canje, no se resta nada. |
| D2 | Agregar tarjeta a una venta cerrada | Sí, hasta 3 horas después de la venta. Después, con aprobación de un admin (como la cancelación). |
| D3 | Límite diario | Un sello por día por tarjeta, sin cambios. |
| D4 | Canje en la venta | Producto en $0. Si la venta tiene varios productos, el cajero elige cuál es el premio. Siempre se guarda como venta con el descuento de 1 producto. |
| D5 | Venta que no se cierra | Sin venta no hay sello. Si pasa mucho tiempo entre el escaneo y el cierre, se pregunta si debe acumular. |
| D6 | Varias tarjetas por venta | Sí, con al menos 1 producto por tarjeta (1 producto = máximo 1 tarjeta). |
| D7 | Escáner de Lealtad | Se queda. |

## 3. Cómo funciona hoy (lo que condiciona el diseño)

- La venta se crea en **un solo POST** (`/api/admin/sales`, o `/api/admin/point/register-sale` cuando se cobra con la terminal Point). No existe una "venta abierta" en el servidor: el carrito y las comandas viven en el navegador (`localStorage`).
- Point cobra **primero** y registra la venta después; el servidor revalida el precio. En los últimos 30 días, 36 de 40 ventas con tarjeta fueron por Point.
- `sales.sale_date` es solo el día (medianoche); la hora real está en `created_at`.
- Ventas con fecha atrasada de un cajero quedan `pending_approval`; cancelar: directo (admin) o `request-delete` → aprobación.
- Campañas NxM y porcentaje se aplican en el servidor al crear la venta.
- Canje (fase 1): solo con el QR, transacción con la tarjeta bloqueada, `request_id` contra dobles canjes. Visita O canje, nunca ambos en el mismo escaneo.

## 4. Diseño propuesto

### 4.1 Escanear en el punto de venta
- Botón "Tarjeta de lealtad" en el carrito / comanda. Abre el mismo escáner (QR o búsqueda por celular).
- `POST /api/admin/pos/loyalty/scan` devuelve la tarjeta (nombre, sellos, premio disponible) **sin modificarla** y un **comprobante de escaneo** firmado por el servidor: tarjeta, cómo se leyó (QR o celular), hora del escaneo. El navegador lo guarda con el carrito o la comanda.
  - La hora sale del servidor (el navegador no la puede falsear) y sirve para la regla D5.
  - "Leída con QR" queda probado por el servidor: solo un comprobante de QR permite canjear (regla de la fase 1).
- La tarjeta se puede quitar del carrito antes de cobrar.

### 4.2 Al cerrar la venta
Los dos caminos (`/sales` y Point `register-sale`) reciben `loyaltyCards: [{ token, confirmLate? }]` (y `rewardItem` en la parte 2) y llaman a la misma función **justo después de guardar la venta**. Hoy la venta no se guarda en una sola transacción (venta, productos e inventario van por separado), así que la lealtad va en su propia transacción por tarjeta: nunca hay sello sin venta, un reintento no da otro sello (único venta+tarjeta), y si la lealtad falla la venta queda registrada (se anota en el log y la tarjeta se puede agregar después desde Ventas, parte 4). Con Point esto es obligatorio: el cliente ya pagó.
1. Validar cada comprobante (firma, tienda, que no venza: 24 h, para cubrir comandas largas).
2. Reglas de la venta: no repetir tarjeta; tarjetas ≤ unidades pagadas (D6).
3. Por tarjeta, con la fila bloqueada (`FOR UPDATE`, igual que el escáner):
   - **Con canje** (`rewardItem`): solo si el comprobante es de QR y hay premio disponible → movimiento `redeem` ligado a la venta; **sin sello** para esa tarjeta (visita O canje).
   - **Sin canje**: sello si no tiene ya uno ese día (D3); si ya lo tiene, queda ligada a la venta sin sello.
   - Tarjeta anulada, bloqueada o de un programa inactivo: la venta se registra igual, sin sello (nunca se bloquea una venta por la lealtad).
4. Tabla nueva `sale_loyalty_cards` (venta, tarjeta, comprobante, hora de escaneo, movimiento de sello o canje, agregada tarde sí/no, quién). Es la base de los reportes.
5. Los avisos (visita, premio, canje) salen después del commit, como hoy.

### 4.3 El premio como producto en $0 (D4)
- El cajero marca **una unidad** de una línea como premio. Si hay un solo producto, se marca solo.
- El servidor calcula el descuento (no lo manda el navegador): el precio de esa unidad. Se guarda como descuento de la venta y en `sale_loyalty_cards`.
- La unidad del premio **no cuenta** para campañas NxM/porcentaje (evita doble descuento) ni para la regla "1 producto por tarjeta".
- **Point**: el monto que se cobra ya incluye el descuento. Si al registrar la venta el premio ya no está disponible (otro cajero lo canjeó en esos segundos), la venta se registra igual (el cliente ya pagó) y queda una alerta en Auditoría para que un admin decida.

### 4.4 Mucho tiempo entre escaneo y cierre (D5)
- Si pasaron más de **N minutos** (sección 6) entre el escaneo y el cobro, antes de cobrar sale: "Esta tarjeta se escaneó hace 3 h 10 min. ¿Sumar el sello en esta venta?" Sí / No (si es No, la tarjeta se quita).
- El servidor revisa lo mismo con la hora del comprobante: sin la confirmación, no da el sello.

### 4.5 Agregar la tarjeta después (D2)
- En Ventas → detalle de la venta: "Agregar tarjeta".
- Hasta 3 h después de `created_at`: directo. Después: solicitud que aprueba un admin en Aprobaciones.
- El sello cuenta para el **día de la venta** (límite diario de ese día).
- Mismas reglas de 4.2 (no repetir, 1 producto por tarjeta), contando las tarjetas que ya tiene la venta.
- No se puede agregar a una venta cancelada ni pendiente de cancelar.

### 4.6 Cancelación (D1)
Al pasar la venta a `cancelled` (directo o al aprobar la solicitud), por cada tarjeta ligada:
- **Sello**: se quita si todavía está en la tarjeta (`puntos ≥ sello`). Si ya se consumió en un canje, no se resta nada y queda anotado. Nunca puntos negativos. Si ese sello había completado un premio que aún no se canjea, el premio desaparece (es lo correcto: el sello no debió existir).
- **Canje dentro de la venta cancelada**: ver sección 6.
- Movimiento `adjust` con nota "Venta cancelada", ligado a la venta, y aviso a la tarjeta (sin notificación).

### 4.7 Fuera de alcance de esta fase
Puntos por monto, reportes, editar productos de una venta (hoy no existe), premio ligado a productos o categorías específicas.

## 5. Casos especiales revisados

| Caso | Qué pasa |
|------|----------|
| Doble clic / reintento al cobrar | La venta no tiene hoy protección contra duplicados. Se agrega una clave por cobro (como el canje): un reintento no crea otra venta ni da otro sello. |
| Misma tarjeta en dos comandas abiertas | Se permite escanear; al cerrar, la segunda venta del día queda sin sello (D3). Si la segunda trae canje y el premio ya se usó en la primera: sin canje, se avisa al cajero antes de cobrar (en Point, ver 4.3). |
| La tarjeta recibió sello en el escáner de Lealtad ese día | La venta queda ligada, sin sello (D3). |
| Se cancela la primera venta del día y había una segunda sin sello | El sello no "pasa" a la segunda. Más simple y raro; se puede agregar después si hace falta. |
| Cliente sin teléfono | Búsqueda por celular: se liga y da sello, pero no permite canjear (fase 1). |
| Carrito recargado / navegador cerrado | El comprobante está en `localStorage` con el carrito; vence a las 24 h. |
| Venta con fecha atrasada (`pending_approval`) | Ver sección 6. |
| Tienda sin módulo de lealtad, o cajero sin `loyalty.scan` | No aparece el botón. |
| Tienda con varios programas | Cada tarjeta acumula en su propio programa. |

## 6. Decisiones adicionales (2026-12-05)

1. **Cancelar una venta que incluía un canje: se devuelve el premio.** Los premios no se guardan aparte: la tarjeta
   tiene un solo saldo de puntos y los premios disponibles se calculan (`puntos ÷ meta`, hacia abajo). Canjear resta
   la meta; devolver el premio suma **lo que se restó en ese canje** (guardado en el movimiento), no la meta actual,
   por si la meta del programa cambió entre el canje y la cancelación. Movimiento `adjust` "Venta cancelada:
   premio devuelto", ligado a la venta.
2. **Agregar tarjeta después por celular: sí, solo para el sello**, y nunca como opción principal: el escáner de QR
   es siempre lo primero que se ofrece (también al ligar tarjetas a una comanda); la búsqueda por celular queda
   como enlace secundario "¿No trae su teléfono?". El canje tardío no se permite.
3. **Pregunta por tiempo entre escaneo y cierre: 120 minutos.**
4. **Ventas con fecha atrasada: sí se pueden ligar tarjetas.** El sello se da al aprobarse, para el día de la
   venta; sin canje.
5. **"1 producto por tarjeta" cuenta unidades** (2 lattes = 2 tarjetas). La unidad del premio no cuenta.
6. **Cualquier producto puede ser el premio** (el cajero sabe cuáles entran); los modificadores se cobran.

## 7. Partes (para construir y probar por separado)

1. **Hecha (2026-12-05).** Comprobante de escaneo + ligar tarjetas al crear la venta (`/sales` y Point) + sello al cierre + clave contra duplicados. Incluye también, para no dejar estados a medias en prod: quitar el sello al cancelar (sin la devolución de premio, que llega con la parte 2), ventas con fecha atrasada (sello al aprobarse) y la regla de las 2 h (antes era la parte 5).
2. **Hecha (2026-12-05).** Canje como producto en $0 (incluye Point y campañas). El cajero toca "Usar premio" en la tarjeta (solo leída por QR) y, si hay varios productos, elige cuál va gratis. Vale el precio de catálogo (los modificadores se cobran), las campañas corren sin esa unidad, la tarjeta no suma sello y solo las tarjetas que suman sello necesitan un producto pagado. Venta normal: si la tarjeta ya no tiene premio se rechaza antes de guardar. Point: se registra con el descuento y queda `loyalty_reward_without_prize` en Auditoría. Ventas con fecha atrasada no pueden canjear. Las reglas del premio viven en `applyRewardUnits` (servidor) y `lib/pos-rewards.ts` (POS), con pruebas que las mantienen iguales; el canje usa la misma función que el escáner (`lib/loyalty/movements.ts`).
3. **Hecha (2026-12-05).** Cancelación: se quita el sello (parte 1) y se devuelve el premio canjeado en la venta (lo que restó ese canje, no la meta actual).
4. **Hecha (2026-12-07).** Agregar tarjeta después, desde Ventas → detalle (mismo escáner del POS: QR primero, celular como alternativa; nunca premio). Directo si la agrega su cajero dentro de 3 h de la venta, o un admin (`users.manage`) en cualquier momento; si no, queda `requested` y un admin la aprueba o rechaza en Aprobaciones (también cuenta en la campana). Mismas reglas: una vez por venta, 1 producto pagado por tarjeta que suma sello, sello del día de la venta (límite diario incluido). Si la venta se cancela con una solicitud pendiente, se rechaza. Auditoría: `loyalty_card_added_late`, `loyalty_card_add_requested`, `loyalty_card_add_approved/rejected`.
5. Regla del tiempo entre escaneo y cierre.

Cada parte con pruebas de API y de navegador, en staging antes de prod.
