# Tienda de solo Lealtad

StoreHub vende dos productos por separado: **POS** y **Lealtad**. Este documento explica cómo se activa un cliente
de solo Lealtad, qué ve y qué decisiones se tomaron. Es la referencia del informe de la tarea "solo Lealtad".

## Cómo se decide qué productos tiene una tienda

`config.modules` de la tienda (se cambia SOLO desde el panel de plataforma):

| Clave | Significado |
|---|---|
| `loyalty: true` | Tiene Lealtad |
| `pos: false` (explícito) | **No** tiene POS. Ausente o `true` = tiene POS (tiendas anteriores a esta regla) |
| `loyaltyMultiProgram`, `loyaltyCardTypes` | Add-ons de Lealtad |

Función compartida: `storeProductsOf(config)` en `packages/schemas/src/store-products.ts` (API y web).
`PUT /api/admin/settings` ya no acepta estas claves: solo guarda `multicomanda`, `modifiers`, `requireCashAmount`,
`tipReminder`, `cashSessions` (`apps/api/src/lib/store-modules.ts`).

## Qué cambia con `pos: false`

- **Menú del admin:** solo Lealtad, Documentos, Usuarios, Auditoría y Configuración. Se ocultan Dashboard, Punto de
  Venta, Ventas, Caja, Inventario, Campañas (ofertas de POS), Analytics y Aprobaciones. Las rutas escritas a mano
  (`/pos`, `/sales`, `/bulk`, …) regresan a Lealtad.
- **Después del login:** cae en Lealtad (admin, gerente y cajero).
- **API:** las rutas de POS (productos, categorías, inventario, bulk, modificadores, campañas de ofertas, Point, ventas,
  caja, analytics, imágenes de producto, integración POS+Lealtad) responden `403`
  `{ "error": "Esta tienda no tiene contratado el punto de venta.", "code": "pos_not_contracted" }`
  (`apps/api/src/middleware/pos-enabled.ts`). Las rutas públicas (`/api/public/*`) no cambian.
- **Configuración:** sin módulos de POS, sin pagos en línea (Mercado Pago / Point) y sin "inicio de semana" (es de Analytics).
- **Página pública `/t/<slug>`:** lleva directo al registro de lealtad (no hay catálogo).
- **Avisos de dinero (tarjetas de regalo y cashback):** sin "corte de caja ni reportes de ventas".

## Roles de una tienda de solo Lealtad

| Rol | Permisos |
|---|---|
| administrador | `loyalty.scan`, `loyalty.manage`, `users.manage`, `settings.manage`, `audit.view`, `documents.manage` |
| gerente | `loyalty.scan`, `loyalty.manage`, `audit.view`, `documents.manage` |
| cajero | `loyalty.scan` |

No se crean `almacenista` ni `cajero_almacenista`.

## Cambiar de plan (panel de plataforma → Editar)

- **Agregar POS** (`posEnabled: true`): `pos`, `inventory`, `analytics` en `true`; los roles por defecto recuperan sus
  permisos de POS (unión con lo que ya tenían) y se crean los que faltaban. Los roles personalizados no se tocan.
- **Quitar POS** (`posEnabled: false`): oculta todo y la API responde 403. **No borra nada** (ventas, productos, caja y
  roles se quedan; los roles conservan sus permisos de POS, que la API ya no deja usar). Al volver a activarlo todo sigue ahí.
- Una tienda no puede quedarse sin productos (400).
- `POST /api/platform/tenants` acepta `products: ["pos" | "loyalty", …]`; sin `products` hace lo de siempre (solo POS).

## Decisiones de producto

- "Caja" en los textos al cliente ("muéstrala en caja") se queda: se refiere al mostrador, no al módulo de caja.
- Canjear un premio exige escanear el QR (decisión anterior, no cambió): una computadora sin cámara no puede canjear.
- El rol se sigue llamando "cajero".
