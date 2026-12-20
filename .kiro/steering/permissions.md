# Roles y Permisos — StoreHub

## Roles y sus permisos

| Rol | Permisos |
|-----|----------|
| **administrador** | `sales.create`, `sales.view`, `sales.delete`, `sales.override_price`, `sales.discount`, `sales.backdate`, `inventory.view`, `inventory.manage`, `inventory.restock`, `analytics.view`, `audit.view`, `settings.manage`, `users.manage`, `documents.manage`, `cash.view`, `loyalty.scan`, `loyalty.manage` |
| **gerente** | `sales.create`, `sales.view`, `sales.delete`, `sales.override_price`, `sales.discount`, `sales.backdate`, `inventory.view`, `inventory.manage`, `inventory.restock`, `analytics.view`, `audit.view`, `documents.manage`, `cash.view`, `loyalty.scan`, `loyalty.manage` |
| **cajero** | `sales.create`, `sales.delete`, `sales.discount`, `loyalty.scan` |
| **almacenista** | `inventory.view`, `inventory.restock` |
| **cajero_almacenista** | `sales.create`, `sales.delete`, `sales.discount`, `inventory.view`, `inventory.restock`, `loyalty.scan` |

`sales.discount` = poner un descuento manual en una venta (migración 0049: la reciben los roles que ya tenían `sales.override_price`; migración 0052: también todo rol con `sales.create`, para que el cajero pueda descontar en el mostrador). Quien tiene `sales.discount` pero no `sales.override_price` está limitado por el ajuste de la tienda `cashierDiscountMaxPercent` (0–100, 100 si no se ha fijado), sobre el total de los productos después de ofertas y premios, redondeado hacia abajo al centavo.
Sin él, un descuento mayor a 0 en `POST /api/admin/sales` responde 403. Con él, el descuento se limita a lo que queda después de campañas y premios
(el total nunca es negativo) y se audita (`manual_discount`).
`loyalty.scan` = escáner de lealtad (sumar visita, buscar por nombre o celular) y, en la pestaña Tarjetas, solo el buscador
y "Entregar tarjeta" de sellos, cupón y descuento (regalo y cashback solo admin/gerente: 403 en el servidor);
`loyalty.manage` = lista de tarjetas, bloquear/anular/ajustar/recargar/vender, campañas y programa.
Campañas (`/api/admin/loyalty/campaigns`: crear, enviar ahora o programar, editar y cancelar las programadas) son solo `loyalty.manage`; ver `.kiro/specs/loyalty-scheduled-campaigns.md`.
Los cajeros ven las pestañas Escáner y Tarjetas (migración 0034; búsqueda central: `.kiro/specs/loyalty-search.md`).
Búsqueda: `GET /api/admin/loyalty/cards/search?q=` (`loyalty.scan`): máx. 10 resultados, 60 por minuto por usuario y, para
quien no tiene `loyalty.manage`, máx. 300 tarjetas distintas en 10 minutos; solo nombre y últimos 4 dígitos del celular.

## Qué puede hacer cada rol

### Cajero
- POS: ver productos, crear ventas, vaciar carrito
- Ventas: ver historial de ventas, solicitar eliminación (va a aprobaciones)
- Perfil: ver su info, cambiar su contraseña
- **NO puede**: backdatear ventas, ver dashboard/analytics, gestionar inventario, gestionar usuarios, ver auditoría, cambiar configuración

### Almacenista
- Inventario: ver productos, reabastecer stock
- Perfil: ver su info, cambiar su contraseña
- **NO puede**: crear ventas, ver ventas, ver analytics, gestionar usuarios

### Cajero + Almacenista
- POS: ver productos, crear ventas
- Ventas: ver historial de ventas, solicitar eliminación (va a aprobaciones)
- Inventario: ver productos, reabastecer stock
- Perfil: ver su info, cambiar su contraseña
- **NO puede**: backdatear ventas, ver analytics, gestionar usuarios

### Gerente
- Todo lo del cajero + almacenista
- Dashboard y Analytics
- Eliminar ventas directamente (sin aprobación)
- Backdatear ventas
- Override de precios
- Ver auditoría
- Gestionar documentos
- **NO puede**: gestionar usuarios, cambiar configuración

### Administrador
- Todo

## Endpoints y permisos requeridos

| Endpoint | Permiso(s) | Notas |
|----------|-----------|-------|
| `GET /api/admin/products` | `inventory.view` OR `sales.create` | Cajero necesita ver productos para el POS |
| `POST /api/admin/products` | `inventory.manage` | |
| `PUT/DELETE /api/admin/products/:id` | `inventory.manage` | |
| `POST /api/admin/inventory/restock` | `inventory.restock` | |
| `GET /api/admin/sales` | `sales.view` OR `sales.delete` | Cajero puede ver ventas para solicitar eliminación |
| `GET /api/admin/sales/:id` | `sales.view` OR `sales.delete` | |
| `POST /api/admin/sales` | `sales.create` | + `sales.backdate` si saleDate ≠ hoy |
| `DELETE /api/admin/sales/:id` | `sales.delete` + `users.manage` | Solo admin/manager directo |
| `POST /api/admin/sales/:id/request-delete` | `sales.delete` | Cajero → va a aprobaciones |
| `POST /api/admin/sales/:id/approve` | `sales.view` | Admin/manager aprueba/rechaza |
| `GET /api/admin/analytics` | `analytics.view` | |
| `GET /api/admin/analytics/yearly` | `analytics.view` | |
| `GET /api/admin/users` | `users.manage` | |
| `POST/PUT/DELETE /api/admin/users/*` | `users.manage` | |
| `GET /api/admin/roles` | `users.manage` | |
| `GET /api/admin/settings` | `settings.manage` | |
| `PUT /api/admin/settings` | `settings.manage` | |
| `GET /api/admin/audit` | `audit.view` | |
| `GET /api/admin/profile` | (cualquier usuario autenticado) | |
| `PUT /api/admin/profile/password` | (cualquier usuario autenticado) | |
| `GET/POST /api/admin/bulk/*` | `inventory.manage` | |
| `GET /api/admin/loyalty/cards/search` | `loyalty.scan` | Búsqueda en vivo (nombre o celular), datos mínimos |
| `POST /api/admin/loyalty/cards/:id/handoff` | `loyalty.scan` | Regalo y cashback: además `loyalty.manage` |
| `GET /api/public/*` | (sin autenticación) | Info pública del tenant |

## Navegación visible por rol

| Sección | Permiso que la muestra |
|---------|----------------------|
| Dashboard | `analytics.view` |
| Punto de Venta | `sales.create` |
| Ventas | `sales.delete` |
| Caja | `cash.view` (+ módulo `cashSessions` activo) |
| Inventario | `inventory.view` |
| Analytics | `analytics.view` |
| Aprobaciones | `users.manage` |
| Documentos | `documents.manage` (+ producto POS: no aparece en tiendas de solo Lealtad) |
| Usuarios | `users.manage` |
| Auditoría | `audit.view` |
| Configuración | `settings.manage` |
| Mi perfil | (siempre visible) |

## Notas importantes

- El POS **no envía `saleDate`** si la fecha es hoy → así no se activa el check de `sales.backdate`
- Solo si el usuario cambia la fecha explícitamente a un día diferente se requiere `sales.backdate`
- Si el usuario NO tiene `sales.backdate` pero cambia la fecha → la venta se crea como `pending_approval` y va a aprobaciones
- Si el usuario SÍ tiene `sales.backdate` → la venta se aprueba directamente
- La eliminación de ventas por cajeros **siempre** pasa por aprobación (admin/manager debe aprobar)
- Admin/manager eliminan directamente sin aprobación
- `/api/public/info` se usa para cargar branding/colores en el layout (no requiere permisos)
