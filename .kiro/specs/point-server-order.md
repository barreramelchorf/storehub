# Point: el servidor decide el monto del cobro (L21, decisión D-5)

Interruptor por tienda: `config.modules.pointServerOrder` (llave de plan, apagada por defecto). Solo la plataforma lo cambia:
`PUT /api/platform/tenants/:id` con `{ "pointServerOrderEnabled": true|false }` (debe ser booleano; sin POS siempre queda apagado).
Configuración no puede tocarlo (`STORE_CONTROLLED_MODULES` no lo incluye).

## Flujo con el interruptor ENCENDIDO
1. `POST /api/admin/point/charge` recibe el carrito (`items` con ids y cantidades, `loyaltyCards`, `discount`, `tip`,
   `onBehalfOfUserId`, `clientRequestId`, `expectedTotal`). Nunca un monto: con `amount` responde 409 `POINT_RELOAD_REQUIRED`.
2. El servidor valida, calcula con `priceSaleItems` (tolerante con stock, igual que hoy), premios (`claimPrizeProof`),
   campañas, `resolveManualDiscount` (sobre el tope del cajero: 403 antes de cobrar) y guarda la fila `point_orders`
   (migración 0054) con el carrito congelado. Cobra a la terminal exactamente `total` (idempotency key = id de la orden).
   `expectedTotal` distinto del total real: 409 `POINT_TOTAL_CHANGED` con `serverTotal`; el POS pregunta y reenvía.
3. `register-sale` recibe solo `{ orderId }`, verifica con Mercado Pago y registra desde la fila (`registerPointOrder`,
   una transacción). Lo pagado de más es propina (arriba de max(venta, $200): fila `point_tip_unusual`); de menos se
   registra igual (`point_underpaid`). Idempotente por `sales.point_order_id` único.
4. Cancelar: solo se marca cancelada si Mercado Pago confirma que no se pagó; si ya se pagó responde 409 y se registra.
5. Worker `point-reconcile` (cada 2 min, `POINT_RECONCILE_CRON`): órdenes abiertas con más de 8 minutos se consultan en
   Mercado Pago. Pagada: se registra (`point_reconciled`; si falla `point_paid_not_registered`). Cancelada/vencida: se
   cierra y suelta los premios. Sin id de MP: `failed` + `point_charge_unconfirmed`. A las 24 h sin resolver: `expired`.

## Con el interruptor APAGADO
Todo igual que antes (monto del navegador + protecciones de L06). Una pantalla nueva recibe 409 `POINT_RELOAD_REQUIRED`.
Una orden congelada antes de apagar se sigue registrando (camino de vuelta). Encender: con el POS sin cobros en curso.

## Eventos de auditoría
Nuevos: `point_reconciled`, `point_tip_unusual`, `point_charge_unconfirmed`. Existentes con `source: 'server_order'` o
`reason: 'cart_without_server_order' | 'register_failed' | 'reconcile_failed'`: `point_paid_not_registered`, `point_underpaid`,
`manual_discount`, `campaign_applied`.

## Simulador (POINT_MOCK)
`mock-resolve` acepta `amount` (propina en la terminal). `POST /api/admin/point/mock-reconcile {graceMinutes}` corre la
reconciliación en el proceso de la API (las órdenes del simulador viven en su memoria; el worker no las ve).

## Prueba en staging
Ver el reporte del lote: encender, vender con simulador (normal, propina en terminal, cancelar, recargar la página a mitad
del cobro, precio cambiado), `mock-reconcile`, apagar.
