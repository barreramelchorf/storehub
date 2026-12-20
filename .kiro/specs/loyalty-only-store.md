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

- **Menú del admin:** solo Lealtad, Usuarios, Auditoría y Configuración. Se ocultan Dashboard, Punto de Venta, Ventas,
  Caja, Inventario, Campañas (ofertas de POS), Analytics, Aprobaciones y Documentos (PDF). Las rutas escritas a mano
  (`/pos`, `/sales`, `/bulk`, `/documents`, …) regresan a Lealtad.
- **Después del login:** cae en Lealtad (admin, gerente y cajero).
- **API:** las rutas de POS (productos, categorías, inventario, bulk, modificadores, campañas de ofertas, Point, ventas,
  caja, analytics, imágenes de producto, documentos PDF, integración POS+Lealtad) responden `403`
  `{ "error": "Esta tienda no tiene contratado el punto de venta.", "code": "pos_not_contracted" }`
  (`apps/api/src/middleware/pos-enabled.ts`). Las rutas públicas (`/api/public/*`) no cambian, salvo los PDF públicos
  (`/<doc>.pdf`, `/api/public/docs/*`): responden 404 "Document not found", igual que un documento que no existe.
- **Configuración:** sin módulos de POS, sin pagos en línea (Mercado Pago / Point) y sin "inicio de semana" (es de Analytics).
- **Página pública `/t/<slug>`:** lleva directo al registro de lealtad (no hay catálogo).
- **Avisos de dinero (tarjetas de regalo y cashback):** sin "corte de caja ni reportes de ventas".

## Roles de una tienda de solo Lealtad

| Rol | Permisos |
|---|---|
| administrador | `loyalty.scan`, `loyalty.manage`, `users.manage`, `settings.manage`, `audit.view` |
| gerente | `loyalty.scan`, `loyalty.manage`, `audit.view` |
| cajero | `loyalty.scan` |

No se crean `almacenista` ni `cajero_almacenista`.

**Documentos (PDF) son de POS** (menús, listas de precios). Las tiendas de solo Lealtad creadas antes de este cambio (en
staging, `lealtad-demo`) conservan `documents.manage` en sus roles: no se migra, porque no sirve de nada (el menú lo oculta
y el API responde 403) y al agregar POS lo recuperan igual. Si tenían PDFs, no se borran: dejan de servirse mientras no
haya POS y vuelven al agregarlo.

## Cambiar de plan (panel de plataforma → Editar)

- **Agregar POS** (`posEnabled: true`): `pos`, `inventory`, `analytics` en `true`; los roles por defecto recuperan sus
  permisos de POS (unión con lo que ya tenían) y se crean los que faltaban. Los roles personalizados no se tocan.
- **Quitar POS** (`posEnabled: false`): oculta todo y la API responde 403. **No borra nada** (ventas, productos, caja,
  documentos y roles se quedan; los roles conservan sus permisos de POS, que la API ya no deja usar). Al volver a activarlo todo sigue ahí.
- Una tienda no puede quedarse sin productos (400).
- `POST /api/platform/tenants` acepta `products: ["pos" | "loyalty", …]`; sin `products` hace lo de siempre (solo POS).
- `POST /api/platform/tenants` acepta `adminUsername` (por omisión `admin`, mismas reglas que Usuarios): el dueño entra con
  su correo o con ese usuario.

## Decisiones de producto

- "Caja" en los textos al cliente ("muéstrala en caja") se queda: se refiere al mostrador, no al módulo de caja.
- Canjear un premio exige escanear el QR (decisión anterior, no cambió): una computadora sin cámara no puede canjear.
- El rol se sigue llamando "cajero".

## Usuarios únicos por tienda (migración 0046)

- El usuario (`users.username`) es único por tienda **sin distinguir mayúsculas** ("Admin" = "admin"): índice único parcial
  `users_tenant_username_lower_unique (tenant_id, lower(username)) WHERE username IS NOT NULL`. Las cuentas sin usuario no
  cuentan. El API lo revisa al crear y al editar (409 "Ya existe un usuario…"); el índice cubre las carreras.
- Formato (`packages/schemas/src/username.ts`): se quitan los espacios de los lados; de 3 a 32 caracteres; letras sin
  acentos, números, `.`, `-`, `_`; empieza y termina con letra o número; sin `@` (el login decide correo/usuario por la `@`).
  Una cuenta vieja que no cumpla sigue entrando; la regla solo aplica si se cambia el usuario.
- Login: el usuario se compara sin distinguir mayúsculas; **el correo se compara exacto**, como antes (con otras mayúsculas
  no entra). Fallo: 401 "Usuario o contraseña incorrectos" en todos los casos.
- La migración se detiene con un error que lista los repetidos si los hubiera (no crea el índice). Comprobación previa en
  producción, solo lectura:

  ```sql
  SELECT tenant_id, lower(username) AS usuario, count(*) FROM users
   WHERE username IS NOT NULL GROUP BY 1, 2 HAVING count(*) > 1;   -- debe dar 0 filas
  ```
