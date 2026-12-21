# Point: el servidor decide el monto del cobro (L21, decisión D-5)

Bandera interna por tienda: `point_server_order` en la tabla `feature_flags` (migración 0055; sin fila = apagada). NO es un campo
de la plataforma ni de Configuración, no está en `tenants.config` ni en `PLAN_MODULES`, y ninguna pantalla ni respuesta pública la
muestra. Se cambia solo con `scripts/feature-flag.mjs` (ver abajo). Sin POS siempre queda apagada.

- Lectura: `featureFlagOn()` (`lib/feature-flags.ts`) con caché de 5 s por proceso de la API. Cada réplica vuelve a preguntar a la
  base cuando su copia tiene más de 5 s, así que un cambio llega a todas en unos 5 s sin mensajes entre réplicas. Si la base falla se
  usa el último valor conocido; sin ninguno la petición falla antes de cobrar.
- El POS se entera por `GET /api/admin/point/mock-status` (`serverOrder`), no por la configuración de la tienda.
- Configuración (esquema estricto, L10) rechaza o ignora cualquier llave de módulos que no sea suya; la información pública (L09) no
  la incluye porque no está en la configuración. Las filas `feature_flag_changed` de la auditoría no se listan en `/api/admin/audit`.

## Cambiarla: `scripts/feature-flag.mjs`
```
node scripts/feature-flag.mjs <staging|prod|--target-container X> <slug> point-server-order <on|off|status> [--note "..."] [--yes]
```
Corre `psql` con `kubectl exec` en `postgres-v2-0` de `storehub-data-<env>` (o `docker exec` en un contenedor local). `on`/`off` escribe la
fila y una fila `feature_flag_changed` en `audit_log` de la tienda (quién, valor anterior y nuevo, nota) en una transacción, e imprime el
estado antes y después. Rechaza banderas y tiendas desconocidas, y en prod exige `--yes`. `status` solo lee.

## Stock antes de cobrar
Con la bandera encendida, `startPointCharge` rechaza un carrito sin stock suficiente ANTES de cobrar, con la misma función y el
mismo mensaje que la venta de mostrador («No hay suficiente stock de «X». Quedan N.»), sumando renglones del mismo producto. Una orden
ya pagada se registra sin revisar stock (el cobro es final; el stock puede quedar negativo).

## Flujo con la bandera ENCENDIDA
1. `POST /api/admin/point/charge` recibe el carrito (`items` con ids y cantidades, `loyaltyCards`, `discount`, `tip`,
   `onBehalfOfUserId`, `clientRequestId`, `expectedTotal`). Nunca un monto: con `amount` responde 409 `POINT_RELOAD_REQUIRED`.
2. El servidor valida, calcula con `priceSaleItems` (con la revisión de stock del mostrador), premios (`claimPrizeProof`),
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

## "Registrar venta" desde Notificaciones (pestaña "Cobros anormales")
Un aviso `point_paid_not_registered` cuya orden tiene carrito congelado (`point_orders`, aún sin registrar) muestra el botón
«Registrar venta»: `POST /api/admin/notifications/:id/register-sale` (`users.manage`, POS, solo filas de la propia tienda).
Usa `registerFrozenPointOrder`, la MISMA función que `register-sale` del navegador (consulta a Mercado Pago, `registerPointOrder`,
índice único), así que doble clic, otra pestaña o el worker dan una sola venta. La venta queda a nombre de la cajera
(`sale_user_id`); la auditoría `point_registered_by_admin` (entidad: la venta, usuario: el administrador) se escribe en la
misma transacción, solo por quien creó la venta. Mercado Pago sin pago confirmado (cancelado, en proceso, no encontrado): no se
registra nada y se responde en español. Al registrar, el aviso se marca como visto. Sin carrito congelado (flujo con la bandera
apagada, o carrito inválido): no hay botón; el aviso lista los productos (nombres leídos de la tienda por los ids de la
auditoría; «(producto ya no existe)» si falta) para venderlos desde el Punto de Venta.

## Con la bandera APAGADA
Todo igual que antes (monto del navegador + protecciones de L06). Una pantalla nueva recibe 409 `POINT_RELOAD_REQUIRED`.
Una orden congelada antes de apagar se sigue registrando (camino de vuelta). Encender: con el POS sin cobros en curso.

## Eventos de auditoría
Nuevos: `point_reconciled`, `point_tip_unusual`, `point_charge_unconfirmed`, `point_registered_by_admin` (informativo, no es aviso). Existentes con `source: 'server_order'` o
`reason: 'cart_without_server_order' | 'register_failed' | 'reconcile_failed'`: `point_paid_not_registered`, `point_underpaid`,
`manual_discount`, `campaign_applied`.

## Simulador (POINT_MOCK)
`mock-resolve` acepta `amount` (propina en la terminal). `POST /api/admin/point/mock-reconcile {graceMinutes}` corre la
reconciliación en el proceso de la API (las órdenes del simulador viven en su memoria; el worker no las ve).

## Prueba en staging
Ver el reporte del lote: encender, vender con simulador (normal, propina en terminal, cancelar, recargar la página a mitad
del cobro, precio cambiado), `mock-reconcile`, apagar.
