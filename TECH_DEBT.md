# Deudas Técnicas — StoreHub

Pendientes a resolver en siguientes iteraciones.

---

## Alta prioridad

### Quitar `GET /api/admin/loyalty/cards/by-phone`
- Desde la búsqueda central (`GET /cards/search`, spec `loyalty-search.md`) nadie en la web lo llama. Se dejó para el
  despliegue gradual (pods web viejos). Quitarlo (y sus pruebas e2e: `loyalty-redeem`, `loyalty-gift`, `loyalty-search`) en una entrega
  posterior, cuando ya no haya web vieja corriendo.
- Los logs ocultan `q`, `search` y `phone` del query string (`logSafeUrl`); revisar que el access log de Traefik tampoco los guarde.

### ~~Rol "Almacenista" + endpoint de restock~~ ✅
- Nuevo permiso: `inventory.restock` — solo puede sumar stock, no restar ni editar precios
- Rol "Almacenista" (solo restock) y "Cajero+Almacenista" (restock + ventas)
- Endpoint `POST /api/admin/inventory/restock` que solo suma stock, con auditoría
- Toda suma queda en audit_log automáticamente
- Reducciones de stock solo vía ventas o admin/manager con razón obligatoria
- **Implementado en v0.12.0–v0.12.1** (migraciones 0003, 0004)

### ~~CREATE EXTENSION unaccent en migraciones~~ ✅
- Migración 0002: `CREATE EXTENSION IF NOT EXISTS unaccent`
- Idempotente — seguro para prod donde ya existe manualmente
- **Implementado en v0.12.0**

---

## Alta prioridad

### Configuración de colores/branding no aplica cambios ✅
- ~~En Configuración se pueden elegir colores primario y secundario~~
- ~~Al cambiar los colores, no se refleja en el sitio (ni admin ni tienda pública)~~
- **Implementado en v0.13.1–v0.13.2**: CSS variables inyectadas desde tenant config, título dinámico

---

## Media prioridad

### Carrito + Ordenar por WhatsApp (tienda pública) ✅
- **Implementado en v0.13.3–v0.13.6**

### Multicomanda en POS (múltiples cuentas simultáneas)
- Feature específico para restaurantes — debe ser configurable (on/off) desde Configuración → Módulos
- **Concepto**: el cajero puede tener múltiples cuentas/comandas abiertas a la vez (ej: Mesa 1, Mesa 2, Barra)
- **Nombres**: default auto-generado ("Comanda 1", "Comanda 2"), editable si el cajero tiene tiempo
- **UI**: tabs arriba del panel de carrito para switchear entre comandas
  - `[+ Nueva] [Comanda 1 ●] [Mesa 2 ●] [Barra ●]`
  - El contenido del carrito cambia según la tab activa
  - Cada tab tiene su propio carrito independiente
- **Mobile-first**: tabs deben funcionar bien en celular (scroll horizontal, compactos)
- **Persistencia**: todas las comandas abiertas se guardan en localStorage
- **Cobrar**: cierra solo la comanda activa, las demás permanecen
- **Sin límite** de comandas simultáneas
- Complejidad: media-alta (UI de tabs, multi-state management, localStorage multi-cart)

### Pagos divididos / split payments (fase 1: manual) — PARCIALMENTE IMPLEMENTADO, EN PAUSA
- **Caso de uso**: una cuenta se paga con varios métodos (ej: $60 efectivo + $40 tarjeta).
- **Ya hecho en código (commits locales, NO desplegado, NO probado)**:
  - Schema: tabla `sale_payments` (id, saleId FK, method enum, amount) + relación `sales.payments`
  - Migración `0016_add_sale_payments.sql`: crea la tabla + **backfill idempotente** (una fila por venta existente con su método+total, garantiza `SUM(payments)=sales.total` para que el histórico y el cierre mensual cuadren exacto)
  - ⚠️ **CONFLICTO DE MIGRACIÓN AL MERGEAR**: main ya usó `0016` para cash sessions. Al retomar/mergear `feature/split-payments`, renumerar su migración a `0017_add_sale_payments.sql` y ajustar el `_journal.json` (idx 17). Resolver el conflicto del journal manualmente.
  - `saleSchema`: `paymentMethod` ahora opcional + `payments[]` opcional, con refine (requiere uno u otro)
  - Sale creation (`sales.ts`): valida `sum(payments)==total` (2 decimales), setea `sales.paymentMethod` efectivo (único o dominante), inserta filas en `sale_payments`
  - Todos los paths de venta pueblan `sale_payments`: POS manual, terminal (`point.ts` → card), checkout online (`webhooks.ts` → card)
- **Pendiente (tareas 3-6)**:
  - Analytics `salesByPayment`: cambiar para agregar desde `sale_payments` (montos reales por método) en vez del enum único de `sales`. **Crítico**: validar que el histórico da los mismos números tras el backfill (cierre mensual + transferencias deben cuadrar).
  - POS: UI de pago dividido (elegir métodos + montos, validar suma == total)
  - Mostrar desglose del split en el detalle de venta (sales page + dashboard)
  - Verificar builds + correctitud del backfill en staging, luego push
- **Fase 2 (futura)**: integrar el split con el cobro por terminal Point (parte por terminal + parte manual). Hoy el split es solo manual (no dispara terminal).
- **Riesgo clave**: el cambio de analytics no debe perder ni alterar datos históricos — el backfill está diseñado para eso, pero hay que verificarlo contra números reales antes de desplegar a prod.

### Variantes de producto (distinto a modificadores)
- **Problema**: Hoy las variantes se meten como modificadores, pero no lo son. Un modificador es un extra aditivo (leche +$5). Una variante es el **mismo producto en formas mutuamente excluyentes** (Tarta de fresa / mora / piña), cada una con su propio precio y stock. Al meterlas como modificadores, en analytics la info se mezcla (todo cuenta como "Tarta").
- **Diseño propuesto**:
  - Nueva tabla `product_variants`: `id`, `productId` (FK), `name`, `price` (override o delta), `stock`, `sku` (opcional), `active`, `sortOrder`
  - El producto padre puede marcarse como "tiene variantes" → al agregarlo en POS se **obliga a elegir una variante** (selección única, no múltiple como modificadores)
  - `sale_items` debe referenciar la variante específica (`variantId` nullable)
  - Stock se descuenta a nivel variante, no producto
  - **Analytics**: agrupar por variante para que cada una tenga sus propias métricas (top/bottom, ingresos). El producto padre puede mostrar el agregado.
  - Tienda pública: mostrar selector de variante (dropdown o botones)
- **Diferencia clave con modificadores**:
  - Modificador = opcional, aditivo, múltiple (checkboxes)
  - Variante = obligatorio, excluyente, único (radio/selección)
- **Migración**: nueva tabla + `variantId` nullable en `sale_items` + flag `hasVariants` en products (o inferido de si existen variantes)
- **Complejidad**: alta — toca schema, POS, tienda pública, analytics, y descuento de stock
- **Consideración**: un producto podría tener AMBOS (variante + modificadores). Ej: "Tarta de fresa" (variante) + "extra crema" (modificador). El diseño debe soportar la combinación.

### Pre-compilar TypeScript del API (esbuild) ✅ (2026-12-04)
- Antes: API y worker arrancaban con `tsx` (compila al vuelo) → pico de CPU en cada arranque.
- Paso 1 (`247280d`): `apps/api/build.mjs` empaqueta nuestro código y `@storehub/*`; arranque con `node dist/*.js`.
  En staging (límite 300m) bajó de 11-14 s a 7.5-8 s de CPU; el pico seguía (~20 s al límite).
- Perfilado en un pod de staging: >50% del arranque era el cargador de módulos de Node (búsqueda de `package.json`,
  stat/realpath y compilación de miles de archivos de node_modules), 15% recolector de memoria, nuestro código 0.8%.
- Paso 2: el bundle incluye también las dependencias de npm, salvo `sharp` (nativo) y opcionales no instaladas.
  En el mismo pod de staging: 1.9-2.4 s de CPU y listo en 6-8 s.
- Verificado con la imagen de producción (`docker-compose.prod-image.yml`): e2e 64/64 dos veces; pase de Apple con
  certificados de prueba idéntico al de la imagen tsx (imágenes byte a byte, firma y manifiesto válidos); subida de
  imagen (sharp → Garage → lectura webp); correo de bienvenida por Resend. El cobro real de Point usa `fetch` directo
  (el paquete `mercadopago` no se importa), así que no cambia.
- Si se agrega una dependencia que lea archivos junto a su código (`__dirname`), va en `EXTERNAL` de `build.mjs`.
- En staging (`d622216`, pods reales, límite 300m): API ~5 s al límite y lista en ~7.4 s (antes ~8 s al límite y ~20 s);
  worker sin pico visible, listo en ~4 s. La medición (kubectl exec cada segundo) suma algo de CPU propia.
- Siguiente: bajar los límites de CPU de los pods con estos números. Ojo con el HPA de prod (objetivo 70% del request
  de 100m): el pico de arranque lo dispara en cada despliegue.

### CI/CD completo con Pulumi ✅
- **Implementado**: push main → build SHA tag → auto deploy staging; tag v* → re-tag → auto deploy prod
- ~~**Falta**: tests corriendo en CI antes de merge~~ ✅ Job `test` corre API + Web (vitest) y bloquea build/promote-prod si falla
- **Falta**: linting en CI

### Vault (HashiCorp) para secretos
- Instalar Vault en el cluster (stack `support`)
- Vault Injector para inyectar secrets a los pods
- Eliminar secrets de Pulumi config y migrarlos a Vault
- Referencia: ya existe un stack de Vault en el repo de infra viejo

### Wildcard certificate
- Hostinger no tiene webhook para cert-manager DNS-01
- Opciones: migrar DNS a Cloudflare (tiene webhook oficial) o mantener certs individuales por tenant
- Con Cloudflare: wildcard automático, zero config por tenant
- Actualmente cada custom domain necesita entrada en Pulumi YAML + DNS manual

### Crear usuario 'tienda_online' al provisionar nuevos tenants
- La migración 0012 cubre los tenants existentes
- Falta agregar la creación en `apps/api/src/routes/platform.ts` al POST de nuevo tenant
- Sin esto, un tenant nuevo no podrá recibir pagos online hasta que se corra otra migración
- Cambio pequeño: un INSERT más en el endpoint de crear tenant

### Integración Mercado Pago Point (cobro presencial desde POS)
- Conectar el POS del admin con la terminal física Point de MP
- Al darle "Cobrar" con tarjeta, enviar la orden directo al Point vía API
- El Point muestra el monto, cliente pasa tarjeta, pago procesado automáticamente
- Elimina errores manuales (no hay que teclear monto en el Point)
- Feature configurable on/off desde Configuración → Módulos
- Requisitos: cuenta MP vinculada al Point, hardware Point (~$600-900 MXN)
- API: POST /point/integration-api/devices/{device_id}/payment-intents
- Flujo: POS cobra → API crea payment intent → Point recibe → cliente paga → webhook confirma
- Investigar: vinculación de dispositivo, notificaciones de pago, manejo de errores/timeout

### Confirmación de impresión vía webhook (Point)
- Hoy la impresión de tickets/cuenta es request/response: confirmamos que MP **aceptó/encoló** la acción (201 + actionId) y mostramos "✓ Enviado a la terminal". No confirmamos que el papel salió físicamente.
- Modelo real de MP (y Square): la acción de impresión tiene estados (`created` → `printed`/`error`) que se confirman vía **webhook** o consultando `GET /terminals/v1/actions/:id`.
- **Mejora futura**: suscribirse a los webhooks de acciones de terminal de MP para mostrar "✓ Impreso" definitivo o "⚠ Falló la impresión" (ej: sin papel), en vez de solo "enviado".
- El simulador de staging replica el modelo actual (devuelve el actionId, no hace seguimiento del estado final).
- Prioridad: baja — el cajero tiene el papel físico como confirmación inmediata.

### APM / Monitoreo de errores
- Actualmente no hay monitoreo de errores ni métricas de rendimiento
- Opciones gratuitas: Sentry (free tier 5K eventos/mes), Grafana Cloud (free tier), Uptime Kuma (self-hosted)
- Lo mínimo: captura de errores en API y frontend, alertas, trazabilidad
- Ideal: Sentry en frontend (Next.js SDK) + Sentry en API (Fastify plugin) + Uptime Kuma para health checks
- Bonus: dashboards de latencia, error rate, uptime

---

## Baja prioridad

### Favicon configurable por tenant
- Actualmente usa el favicon default de Next.js
- Permitir subir una imagen desde Configuración que se use como favicon
- UI: interfaz de recorte cuadrado (crop) para que el usuario seleccione el área
- Backend: procesar/redimensionar a 32x32 y 180x180 (apple-touch-icon)
- Servir dinámicamente según el tenant (por hostname o slug)
- Complejidad media: requiere crop UI (librería tipo react-cropper), procesamiento de imagen (sharp), y servir el favicon dinámicamente

### Toppings / Modificadores de productos (v2)
- Productos que se pueden agregar como complemento a otros
- En la tienda pública: opción de seleccionar toppings al ver un producto
- En el POS: agregar toppings al registrar venta

### Impresión de tickets
- Generar PDF/HTML de ticket al registrar venta
- Integración con impresoras térmicas (ESC/POS)

### i18n (múltiples idiomas)
- La UI actual está en español
- Agregar soporte para inglés como mínimo

### Worker para jobs async → ver ARCH-1 (sección "Arquitectura: diseñado pero no construido")

## 📌 BACKLOG PRIORITARIO (pedido 2026-11-14, antes del motor de campañas programadas)

### B1 — Reactivar usuarios desactivados  ✅ HECHO (staging, 2026-11-14)
- Decisión: solo el administrador (`users.manage`) desactiva y reactiva; el gerente no.
- Implementado: `POST /api/admin/users/:id/reactivate` + botón "Reactivar" (reemplaza el
  "Inactivo" deshabilitado) con ConfirmDialog. Desactivar y reactivar quedan en el audit log
  (`user_deactivated` / `user_reactivated`).
- Protección: un usuario no puede desactivar su propia cuenta (409). Como quien llama debe
  ser un admin activo, esto basta para que el tenant siempre conserve al menos un admin
  activo; un admin sí puede desactivar a OTRO admin. Caso límite no cubierto: dos admins
  desactivándose mutuamente al mismo tiempo (carrera), improbable.
- Contexto original:
- Verificado en DB (2026-11-14): hoy SOLO el rol `administrador` tiene `users.manage` en
  todos los tenants (demo-cafe en staging; xalli y chickenstore en prod). Por lo tanto solo
  el administrador puede desactivar usuarios. El gerente no ve ni la página Usuarios.
- ⚠️ `DELETE /api/admin/users/:id` no tiene guardas: un admin puede desactivarse a sí mismo
  o desactivar al último admin del tenant y dejarlo sin acceso. Agregar la protección junto
  con la reactivación.
- Hoy desactivar = `DELETE /api/admin/users/:id` (active=false) y no hay forma de revertirlo;
  la UI muestra el botón "Inactivo" deshabilitado (`admin/users/page.tsx`).
- Falta: endpoint de reactivación (o aceptar `active` en el PUT) + botón "Reactivar" con
  ConfirmDialog + audit log.
- ⚠️ DECISIÓN PENDIENTE de permisos: se pidió que lo hagan admin y gerente, pero hoy
  `users.manage` solo lo tiene `administrador` (el gerente NO gestiona usuarios, ver
  `.kiro/steering/permissions.md`). Opciones: (a) permiso nuevo `users.reactivate` para
  admin+gerente (no abre el resto de la gestión de usuarios), (b) dar `users.manage` al
  gerente (cambia el modelo de roles). Recomendado: (a).

### B2 — Previsualizador de la tarjeta de lealtad  ✅ HECHO (staging, 2026-11-14)
- Implementado en `admin/loyalty/PassPreview.tsx`, usado en el form de programa (crear y
  editar): vista Apple/Google, herencia de colores programa → tenant → defaults, y puntos de
  muestra = puntos de bienvenida. Es una vista aproximada, no el .pkpass real.
- Hallazgo: en Google solo se aplica el color de fondo de la clase (el código no envía color
  de texto ni de etiquetas); texto y etiquetas solo aplican a Apple. La UI lo indica.
- Pendiente menor: no hay campo de logo por programa en el form (el preview usa el logo de
  la tienda).
- Texto original del pedido:
- Los selectores de color (fondo/texto/etiquetas) no muestran cómo queda el pase.
- Falta: preview en vivo en el form de programa, tanto al crear como al editar. Debe
  reflejar la herencia de branding (programa → tenant → defaults), nombre del negocio,
  logo, puntos, recompensa. Idealmente una vista tipo Apple Wallet y otra tipo Google.
- Es un render aproximado en HTML/CSS (no el .pkpass real). Aclarar en la UI que es
  referencial.

### B3 — Segundo camino para acumular puntos: búsqueda por teléfono  ✅ HECHO (staging, 2026-11-14)
- Decisiones del usuario: teléfono OBLIGATORIO en el registro, solo México (10 dígitos),
  coincidencia por número completo normalizado, validado en el formulario.
- Implementado: `normalizeMxPhone` (packages/schemas; acepta +52/52/521, espacios, guiones),
  teléfono obligatorio en `loyaltyEnrollSchema` (se guarda normalizado), endpoint
  `GET /api/admin/loyalty/cards/by-phone` (`loyalty.scan`, solo tarjetas activas, devuelve
  nombre/puntos/programa), campo `via: 'qr'|'phone'` en el scan (la transacción queda con
  nota "Visita por teléfono"), y búsqueda en la pestaña Escáner con lista si hay varias.
- La búsqueda compara los últimos 10 dígitos del teléfono guardado, así que números viejos
  con formato libre ("55 4578 3005") también coinciden sin migración.
- ⚠️ Tarjetas existentes sin teléfono (era opcional) no se pueden encontrar por este camino.
- Teléfono duplicado (resuelto 2026-11-14): el registro detecta un celular ya existente en el
  mismo programa y, igual que con el correo, NO crea tarjeta nueva: manda el enlace de
  recuperación al correo con el que se registró la tarjeta existente (el mensaje al cliente no
  revela ese correo). Si la tarjeta vieja no tiene correo, responde 409 y pide ayuda al
  negocio. Las tarjetas anuladas NO cuentan como duplicado.
- Migración 0027 normaliza los teléfonos existentes a 10 dígitos (idempotente; no toca los
  que no se pueden normalizar). Antes de promover a prod, en prod hay 1 tarjeta (xalli) con
  solo 9 dígitos: la migración la deja intacta y no será encontrable por teléfono hasta
  corregirla a mano.
- ⚠️ Política de tarjetas anuladas: hoy una tarjeta anulada NO bloquea el re-registro (el
  mensaje al cajero dice "pide que se registre de nuevo"), así que un cliente anulado por mal
  uso puede registrarse otra vez con los mismos datos. Si se quiere un veto real, hay que
  usar el estado `blocked` (existe en el enum, sin UI) y que cuente como duplicado.
- Pendiente (abuso): un tercero que conozca el correo o celular de alguien puede provocar
  envíos repetidos del correo de recuperación; solo existe el límite global de 100 req/min.
- Texto original del pedido:
- Caso: el cliente olvidó su teléfono/tarjeta. El cajero captura el número celular y el
  sistema devuelve la tarjeta para sumar la visita.
- Requiere: endpoint de búsqueda por teléfono (tenant-scoped, `loyalty.scan`) + UI en la
  pestaña Escáner (campo "o buscar por teléfono"), reutilizando la misma lógica de scan
  (cooldown `maxScansPerDay`, transacción `earn`, push).
- Edge cases a decidir: (1) teléfono es opcional en el enrollment → clientes sin teléfono no
  son encontrables (¿volverlo obligatorio?); (2) normalizar formato (espacios/guiones/+52);
  (3) varios resultados (mismo teléfono en distintos programas) → mostrar lista para elegir;
  (4) coincidencia parcial (últimos 4 dígitos) vs exacta; (5) seguridad/antifraude: el
  teléfono no es secreto, así que registrar en la transacción que fue manual
  (`note: 'Visita por teléfono'`) para auditar abuso.

### B4 — Webcam de escritorio no lee el QR  ✅ ARREGLADO en staging (2026-11-15, f57816f; falta prod y probar con la webcam real)
- Caso: webcam UGREEN 2K, Chrome. El QR del celular salía pequeño en el cuadro y no se leía; con una
  captura agrandada sí.
- Causa raíz (reproducida con cámara falsa de Chrome): `html5-qrcode` dibuja la región de escaneo en un
  canvas del tamaño del visor en pantalla (~240 px, `qrRegion` en su código) y decodifica ESO, así que
  el cuadro de la cámara se reducía antes de decodificar. Un QR de 134 px en un cuadro 1080p (4.6 px
  por módulo, legible para cualquier decodificador) quedaba en ~20 px. Además se pedía la cámara sin
  resolución (Chrome suele dar 640x480) y sin enfoque continuo.
- Arreglo: motor propio `apps/web/src/lib/qr-engine.ts` (sin html5-qrcode, con `jsqr` 1.4.0 de
  respaldo): pide 1080p, enfoque continuo si la cámara lo expone, decodifica el cuadro completo con
  `BarcodeDetector` nativo (jsQR si no existe o falla), selector de cámara que se recuerda
  (`localStorage storehub.scanner.camera`) y una línea con cámara y resolución en uso.
- Antes/después en laboratorio (QR de 7 % del ancho): escáner viejo 0 de 4 videos (1080p, 720p, 480p,
  1080p con desenfoque leve); nuevo lee todos con nativo y con jsQR. Con desenfoque fuerte (núcleo de
  7 px sobre módulos de 4.6 px) nada lee: si la cámara no enfoca, el software no lo arregla.
- Límites conocidos: el laboratorio es optimista (video nítido, sin ruido); no se probó con la UGREEN
  real. Zoom óptico no se usa (Chrome pide un permiso extra de PTZ). Si aún falla con la webcam real:
  revisar la línea "cámara · resolución" que muestra el escáner (¿1920x1080?) y la distancia de enfoque
  mínima de la cámara. Siguen el respaldo por teléfono (B3) y un lector USB (actúa como teclado).

### B5 — Logo de tienda / favicon / logo por programa (diseño a futuro)
- Hoy no existe carga de logo: `ImageUpload` es solo de productos y `config.branding.logoUrl`
  no tiene pantalla. Por eso los pases salen solo con el nombre del negocio como texto
  (Apple usa un ícono transparente de 1x1; Google, `default-logo.png`).
- Cadena de resolución acordada: logo del programa → logo de la tienda → solo texto con el
  nombre del negocio. El backend (`pass-builder.ts`) y el preview ya la implementan; falta
  la carga de imágenes (tienda y programa) y el favicon, junto con el tema pendiente de
  logo/favicon de la tienda.
- Cuidado al diseñarlo: Apple y Google piden formatos distintos (Apple: logo horizontal
  chico más ícono cuadrado obligatorio; Google: logo cuadrado que se recorta en círculo).
  Conviene validar o generar variantes al subir (el API ya usa `sharp`).

### B6 — Recuperación de tarjeta: endurecimiento  ✅ HECHO (staging, 2026-11-15)
- Implementado (todas las opciones propuestas): (a) el enlace del correo ya no se gasta al abrirlo:
  GET solo valida y el POST (claim atómico) lo gasta al presionar "Recuperar mi tarjeta";
  (b) cooldown de 5 min y tope de 3/hora por tarjeta (`enroll-logic.ts`); (d) `error.tsx` amable
  en las rutas públicas de lealtad; y recuperación rápida desde el registro ("¿O quieres
  recuperar tu tarjeta?", solo correo o celular, `POST /api/public/loyalty/recover`, respuesta
  genérica idéntica exista o no la cuenta, solo tarjetas activas, envío en segundo plano).
- Bloqueo de clientes: `POST /cards/:id/block` y `/unblock` (loyalty.manage). La tarjeta
  bloqueada invalida el pase (Apple `voided`, Google EXPIRED), cuenta como duplicado (403 neutro
  al registrarse; no recupera) y no canjea. Anular sigue permitiendo re-registro. Si ya hubo
  una tarjeta anulada del mismo correo/celular en el programa, no se repiten los puntos de
  bienvenida.
- ⚠️ No verificado en dispositivo: si iOS/Google Wallet "des-anulan" un pase ya instalado tras
  Desbloquear (el pase se regenera sin `voided`; el API lo hace, pero falta probarlo en un iPhone).
- Incidente original (2026-11-14, "Application error" al abrir el enlace): sin reproducir; la
  página funciona con el código actual y el intento coincidió con el reemplazo de pods en
  staging (probable desfase de versión durante el deploy). Tip: evitar probar mientras corre un
  deploy.
- Pendiente: el envío del correo de recuperación solo tiene límite por tarjeta; no hay límite por
  IP útil (ver B7).
- Contexto original de la investigación:
- Incidente: el usuario abrió el enlace de recuperación y vio "Application error: a client-side
  exception". El token quedó consumido (el API sí respondió). Reproducido con Chrome headless
  (UA iPhone) sobre el despliegue actual: la página se dibuja bien. El intento coincidió con el
  reemplazo de pods web/api de staging (pods viejos detenidos 05:37:04 y 05:37:18 UTC; intento
  05:37:15 UTC), por lo que la causa más probable es un desfase de versión durante el deploy
  (el navegador pide archivos de un build que acaba de desaparecer). No confirmado.
- Debilidad real: el enlace se consume con un GET. Si algo falla después de la respuesta
  (render, red, cierre de pestaña) o un escáner de correo lo abre antes, el cliente ve "ya fue
  usado" y debe empezar de nuevo. Práctica estándar (Stytch, Supabase, better-auth): el enlace
  solo muestra una página de confirmación y el token se gasta con un POST al presionar un botón.
- Abuso del correo de recuperación (OWASP Forgot Password): limitar por cuenta, no crear más de
  un token activo por ventana, y respuestas genéricas para no enumerar cuentas.
- Opciones a implementar: (a) consumir el token con POST tras un botón "Recuperar mi tarjeta";
  (b) cooldown: si ya hay un token vigente enviado hace < ~5 min, no generar/enviar otro;
  (c) límite por tarjeta (ej. 3 correos/hora) y por IP en el endpoint de registro;
  (d) `error.tsx` en las rutas de lealtad para mostrar un mensaje amable con "Reintentar" en
  lugar de la pantalla genérica de Next.
- Tarjetas anuladas y veto: plataformas de lealtad (Incentivio, LoyaltyPlant) usan un estado
  "bloqueado" que conserva el historial, restringe el canje y marca las cuentas recreadas
  ("linked"), en vez de borrar. Propuesta: separar "Anular" (pase inválido, puede volver a
  registrarse) de "Bloquear cliente" (usa el estado `blocked` existente, cuenta como duplicado
  por correo/celular y rechaza el re-registro con un mensaje neutro), y no repetir los puntos de
  bienvenida si ya existió una tarjeta anulada con el mismo correo/celular en el programa.

### B7 — Límites de peticiones detrás del proxy  ✅ MITIGADO (staging, 2026-11-15) / ✅ IP real recuperada en el cluster (2026-11-15)
- ✅ INFRA HECHA (2026-11-15, 01:25 hora de México, afecta prod+staging, tráfico bajo): el Service de
  Traefik pasó de `externalTrafficPolicy=Cluster` a `Local` (kube-proxy dejó de hacer SNAT). Antes
  de tocar Traefik se verificó con una prueba aislada ya retirada: con `Cluster` se observaba la IP
  interna del proxy y con `Local`, la IP real. En vivo: 0 fallos en 36 comprobaciones de los 3 sitios;
  el pod `svclb` se recreó (sin interrupción visible) y Traefik no se reinició. Persistido con un
  `HelmChartConfig` (`infra/infrastructure/traefik/helmchartconfig.yaml`, aplicado con kubectl).
  El procedimiento de rollback y los detalles de acceso administrativo están en el runbook privado;
  no dependen de Traefik. Traefik sigue sobrescribiendo
  X-Forwarded-For/X-Real-IP falsificados. Aviso: ahora los logs/auditoría pueden contener IPs reales
  de clientes (dato personal); tratar según corresponda.
- ✅ CÓDIGO HECHO en staging (2026-11-15, commit 4020b92; NO está en prod hasta promover):
  `trustProxy` limitado a la red interna del cluster (env `TRUST_PROXY`; nunca `true`), así `request.ip` es
  la IP real y un X-Forwarded-For de un cliente externo se ignora. Límites por IP nuevos: login
  30/15 min por IP (además de 10/15 min por cuenta), registro público 60/h, solicitud de
  recuperación 30/h. Probado en staging con servidor Fastify real (tests) y en vivo: cortan
  exactamente en el intento #31 / #31 / #61; otra IP no se afecta; `request.ip` en los logs es la IP
  real y un X-Forwarded-For falso desde fuera no la cambia. Las pruebas de agotamiento se hicieron
  desde un pod interno con IPs de documentación (203.0.113.x) para no bloquear a nadie real.
- Límites de diseño a recordar: (1) los contadores son en memoria por réplica (prod 2 a 6 réplicas:
  el tope efectivo es hasta N veces mayor; Redis lo resolvería). (2) Los clientes en la misma WiFi
  (p. ej. clientes de una cafetería) comparten IP pública: por eso registro/recuperación son
  holgados. (3) Las llamadas SSR del web al API llegan con la IP del pod web (sin X-Forwarded-For),
  así que comparten el límite general de 600/min por pod web; si el tráfico de la tienda pública
  crece, hacer que el web reenvíe la IP del visitante en X-Forwarded-For. (4) Un pod DENTRO del
  cluster puede fijar su IP con X-Forwarded-For (es la confianza que se le da a la red de pods).
- Problema original: todos los clientes externos llegaban con la IP de Traefik, así que los
  límites por IP eran un solo contador compartido (general 100/min y login 5/15 min EN TOTAL entre
  todos los usuarios; en prod, además, un contador por réplica en memoria).
- Hecho (`lib/rate-limits.ts`): login 10 intentos/15 min POR CUENTA (tenant + usuario/correo, clave
  en `preHandler`); general 600/min; `/health` exento; imágenes públicas 3000/min; web service de
  Apple 2000/min; mensaje 429 en español con el tiempo restante real. Probado en staging: contadores
  independientes por cuenta, 401×10 y 429 al 11º, y el admin real entra mientras otra cuenta está
  bloqueada.
- Investigación previa (IP pública de la laptop [IP de oficina en runbook privado]): antes del cambio el API recibía
  la IP interna del proxy en TODAS las peticiones; la IP real se perdía por el SNAT de kube-proxy.
- Pendiente menor: los contadores viven en memoria de cada réplica (prod: 2 a 6); con Redis serían
  compartidos.
- Texto original del hallazgo:
- `@fastify/rate-limit` (100/min, `server.ts`) usa `request.ip`, y el API no tiene `trustProxy`:
  todas las peticiones externas llegan con la misma IP interna del proxy, así que el límite se
  cuenta entre TODOS los usuarios
  juntos. Hoy el volumen es bajo; con más tráfico habría 429 para clientes legítimos.
- Antes de arreglarlo, verificar cómo reenvía Traefik `X-Forwarded-For` (si lo sobrescribe o
  confía en el del cliente) y configurar `trustProxy` en consecuencia. Mientras tanto no se
  deben agregar límites por IP en rutas nuevas.

### Lealtad — imágenes de Google con nombre por contenido (2026-12-02)
- **Problema que resuelve ("version skew").** Google descarga el logo y los sellos de Android de nosotros. En un
  despliegue gradual, la descarga puede caer en un pod viejo:
  - Si la ruta no existe en el pod viejo, Google rechaza el cambio ("Image cannot be loaded"). Pasó en staging.
  - Si la ruta existe pero el dibujo cambió, Google guarda la imagen vieja bajo la URL nueva, sin error.
- **Solución.** `lib/loyalty/wallet-assets.ts`:
  - Se dibuja el PNG, se sube a Garage como `loyalty-assets/<sha256>.png` y solo después se le pasa la URL
    a Google (`/api/public/storage/...`, ruta que tienen todas las versiones).
  - Mismo dibujo = misma URL.
  - Reintentos (5 s, 30 s, 2 min) solo para fallas pasajeras de Google (5xx/429/red), al arrancar.
- **Limpieza de archivos sin uso:** `apps/api/src/scripts/cleanup-wallet-assets.ts`, se corre a mano dentro de
  un pod del API.
  - Borra solo lo que no usa ninguna clase ni tarjeta activa y tiene 7+ días (`MIN_AGE_DAYS`). El periodo de
    gracia es porque Google puede tener todavía una URL anterior.
  - Por omisión es prueba en seco; `DRY_RUN=false` borra.
  - Pendiente opcional: correrla como CronJob mensual.
- **Ruta vieja `/api/public/loyalty/stamps/...` eliminada** (2026-12-02). Antes se consultó a Google cada tarjeta:
  prod 0 objetos guardados, staging 2 ya con archivos nuevos o sin imagen.

### Lealtad — avisos programados: cumpleaños y última visita  ✅ FASE 1 HECHA (2026-12-04, solo iPhone)
- **Hecho:** worker con cola en Postgres (pg-boss), revisión cada 15 min, hora de envío por programa, bitácora
  `loyalty_notice_log` (un aviso por tarjeta, tipo y periodo), solo tarjetas instaladas. Diseño:
  `.kiro/specs/loyalty-scheduled-notices.md`.
- **Pendiente:** Android (callbacks firmados de Google para saber quién guardó el pase); campañas programadas (G12).
- *Lo que sigue es el registro original del pendiente:*
- **Qué hay:** en el programa, sección "Notificaciones" (columna `loyalty_programs.notifications`, migración
  0029). Cada aviso se puede encender o apagar y tiene un mensaje prellenado editable con variables
  (`{nombre}`, `{negocio}`, `{progreso}`, `{faltan}`, `{premio}`). Lógica en `packages/schemas/src/loyalty-notifications.ts`.
- **Funcionan:** "Al comprar" (`earn`) y "Al alcanzar la recompensa" (`prize`). Se mandan desde el escaneo:
  en Apple como valor del campo "Último aviso" (`changeMessage: '%@'`); en Google con `addMessage` (TEXT_AND_NOTIFY,
  máximo 3 por pase cada 24 h; si se pasa, queda como mensaje sin aviso).
- **No funcionan:** "Cumpleaños" (`birthday`) y "Recordatorio de última visita" (`inactive`, con `days`).
  Se guardan, pero **nada los envía**. El panel los marca "Aún no se envía".
- **Falta:**
  - Un proceso programado (CronJob de k8s diario, o el worker de ARCH-1) que busque las tarjetas
    activas con `birth_date` = hoy (zona horaria de la tienda), o con `last_scan_at` más viejo que
    `days`, y mande el aviso.
  - Un registro de envíos (tabla) para no repetir el aviso: una vez por año en cumpleaños y una vez
    por periodo de inactividad.
  - El mecanismo de envío en Apple: un campo con `changeMessage: '%@'` (como "Oferta"). El valor
    tiene que cambiar para que haya aviso.
  - En Google: la cuota de 3 avisos por día.
- **Decisiones pendientes:**
  - Hora de envío.
  - Tarjetas sin `birth_date`: hoy la fecha es opcional al registrarse.
  - Qué hacer el 29 de febrero.
  - ¿El recordatorio se repite si sigue sin venir?
- **iPhone (comprobado 2026-12-02):** un `changeMessage` sin `%@` NO muestra el texto; iOS pone el genérico
  "La tarjeta de tienda cambió".
  - Por eso el aviso va en el campo de reverso "Último aviso" (`changeMessage: '%@'`). Su valor se guarda en
    `loyalty_cards.last_notice` al escanear (migración 0030).
  - Si el texto se repite, se alterna un espacio de ancho cero al final para que el valor cambie.

### Lección: pruebas de endpoints reales y fechas en SQL crudo
- Un `Date` dentro de ``sql`...` `` de Drizzle (postgres.js) no se serializa y rompe con HTTP 500.
  Pasó en el conteo de escaneos del día (lote `maxScansPerDay`, en staging desde 2026-11-08; no
  llegó a prod: v0.38.0 es anterior). Se corrigió usando operadores tipados (`gte`, `isNotNull`)
  y contando por día de negocio en código (`countScansOnBusinessDay`).
- Las funciones puras pasaban sus pruebas, pero nadie llamó al endpoint real. Regla: tras tocar
  una ruta, probar la llamada real en staging (ver el patrón de pruebas con tarjetas
  `@loyalty-test.invalid` y limpieza posterior).

### Lealtad — dominio dedicado para el web service de passes
- Hoy `loyaltyWebServiceUrl` = `https://storehub.barreramelchorf.top` (prod) y
  `https://storehub-staging.barreramelchorf.top` (staging). Es el host de plataforma.
- Pendiente: comprar un dominio propio (ej. `storehub.top`) y migrar a él para verse más
  profesional (es whitelabel; el host del web service es transparente al tenant).
- **Impacto de la migración** (parametrizado para ser poco intrusivo):
  - Cambiar un solo valor: `pulumi config set loyaltyWebServiceUrl https://<nuevo-dominio>`
    en cada stack + redeploy. Todo el código lo lee de ahí (`getWebServiceBaseUrl()`).
  - ⚠️ OJO con passes YA emitidos: el `webServiceURL` (Apple) y las URLs de imagen (Google)
    quedan embebidos en el pase AL MOMENTO de emitirlo. Los passes viejos seguirán apuntando
    al dominio anterior hasta que se regeneren (un escaneo/campaña los regenera). Por eso el
    dominio viejo debe seguir respondiendo un tiempo tras la migración (mantener el Ingress).
  - El QR de enrollment usa `window.location.origin` (cliente) → migra solo, sin cambio.

### Lealtad — Issuer/cert separados para staging
- Hoy staging y prod comparten el MISMO Pass Type ID de Apple y el MISMO Issuer de Google
  (los "de storehub", que son de producción). Pragmático pero mezcla passes de prueba con
  reales bajo el mismo emisor.
- Pendiente: crear un Pass Type ID de Apple (`pass.top.barreramelchorf.storehub-staging` o
  similar) y un Issuer de Google separados para staging, y cargar esos secretos solo en el
  stack staging. Prod se queda con los actuales ("storehub"). No rompe nada hoy porque
  classId/serialNumber son únicos por tenant/tarjeta.

### Date picker en campo de fecha de nacimiento (enrollment de lealtad)
- El campo `birth_date` en la página pública de registro usa `<input type="date">` nativo.
  Da buena experiencia en móvil (selector nativo del teléfono con rueda de año), pero
  no es visualmente consistente con el `DatePicker` del admin (react-day-picker).
- Opciones evaluadas:
  - A) Extender `DatePicker.tsx` con `captionLayout="dropdown"` de react-day-picker (prop
    opcional `yearNavigation` para no romper el POS). Mejor consistencia visual.
  - B) Tres selects nativos (día/mes/año). Mejor UX para fechas de nacimiento.
  - C) Mantener `<input type="date">` (buena UX móvil, simple). **Estado actual.**
- Decisión pendiente. Si la captura es mayormente en móvil, C puede quedarse. Si se
  captura en desktop con frecuencia (cajero), A o B valen la pena.

### Lealtad — tipos de tarjeta (regalo, cashback, cupón, descuento) con el POS (2026-12-06)
Spec: `.kiro/specs/loyalty-card-types.md`. StoreHub se usa en 3 formatos: **solo POS**, **solo lealtad** y **lealtad + POS**.
Los tipos nuevos se construyen para **solo lealtad**; esto es lo que falta para **lealtad + POS** (no hacerlo antes de decidirlo):
- **Guarda de tipo en el POS.** `lib/loyalty/pos.ts` (`stampInTx`) llama `addStamp` a cualquier tarjeta activa sin revisar el tipo, y
  `routes/pos-loyalty.ts` deja escanearla. Con una tarjeta de regalo/cupón/cashback/descuento ligada a una venta se registra un
  "sello" sin sentido (`points`, `total_visits`, fila `earn`). No mueve saldo ni usos y la venta no falla. Corregir: estado
  `inactive`/"sin sello" si `card_type <> 'stamps'` en `pos.ts`, y mensaje en el escáner del POS. Nunca lanzar error desde `addStamp`
  (una venta de Point ya cobrada no puede fallar por lealtad).
- **Método de pago "saldo de tarjeta".** Hoy un pago con saldo de regalo/cashback se registra como venta en efectivo y la carga de una
  tarjeta de regalo cobrada en efectivo no entra a la sesión de caja: el **arqueo** (corte de caja) no cuadra. Falta un método de pago
  "saldo" en ventas/sesiones de caja y que cargar saldo sea una entrada de efectivo que no es ingreso por ventas.
- **Cashback ligado a la venta.** Acumular desde el total real de la venta (hoy lo captura el cajero en el escáner de Lealtad, con `op: 'purchase'`; un error de captura se corrige con la reversa). Si el saldo de cashback paga parte de una venta, en el POS hoy se registra la venta completa: el cajero aplica el descuento a mano. Las funciones de dinero de
  `movements.ts` ya aceptan `saleId` y `at` para esto; falta el índice único venta+tarjeta y el estado en `sale_loyalty_cards`.
- **Cancelación/devolución de venta** con cashback o saldo usado: hoy es una reversa manual de un gerente (`reversal`); con el POS debe
  ser automática, como el sello (loyalty-pos.md 4.6).
- **Reportes** (ingresos de clientes leales, costo de beneficios) no incluyen dinero de tarjetas hasta integrarlo.
- Mientras tanto el panel muestra un aviso fijo en los programas de regalo/cashback sobre el efectivo y el corte de caja.
- **Cupón en una venta del POS:** hoy el cajero lo usa en el escáner de Lealtad y aplica el descuento a mano en la venta; ligarlo a la venta
  (como el premio en $0) y devolverlo al cancelarla queda para la integración.

- **Descuento en una venta del POS:** hoy el cajero ve el % en el escáner de Lealtad y lo aplica a mano en la venta (el uso queda
  registrado aparte). Con el POS, el descuento se aplicaría en el servidor como las campañas de porcentaje y quedaría ligado a la venta.

Detalles menores de los tipos (solo lealtad), por si se vuelven un problema:
- El cartel con QR de un cupón agotado o terminado sigue mostrando el QR; la página que abre ya dice que se acabó.
- Las campañas llegan también a cupones usados (el pase sigue instalado, marcado inválido); filtrarlos sería una regla por tipo en
  `campaigns.ts`.

---

## Completados ✅

- ~~Rol "Almacenista" + endpoint de restock~~ — v0.12.0–v0.12.1: permiso `inventory.restock`, roles almacenista/cajero_almacenista, endpoint con audit log
- ~~CREATE EXTENSION unaccent en migraciones~~ — v0.12.0: migración idempotente `IF NOT EXISTS`
- ~~Configuración de colores/branding no aplica~~ — v0.13.1–v0.13.2: CSS variables desde tenant config, título dinámico, sin flash
- ~~Dashboard "Ventas del mes" mostraba 30 días atrás~~ — v0.12.2: corregido a 1ro del mes actual
- ~~NEXT_PUBLIC_API_URL placeholder~~ — Resuelto: entrypoint sed + runtime injection funciona
- ~~Panel Super Admin~~ — Existe en `/platform` con CRUD de tenants y custom domains
- ~~Migración Xalli~~ — 94 productos, 119 ventas, 577 items, 3 usuarios, 17 imágenes migrados
- ~~Custom domain routing~~ — Middleware Next.js reescribe /admin/* en dominios propios
- ~~Token refresh automático~~ — Interceptor 401 + refresh proactivo implementado
- ~~Tenant-scoped tokens~~ — localStorage por tenant, sin data leaks
- ~~Configurable resources/HPA~~ — Controlados desde Pulumi YAML por stack

---

## Notas para retomar

- **GitHub Actions**: build en push a main o tags `v*`.
- Credenciales, claves de plataforma, IPs públicas, contextos de acceso, rutas de llaves y runbooks de recuperación se conservan únicamente en el gestor de secretos y la documentación privada de operaciones.
- El seguimiento no sensible de hallazgos y remediaciones está en `SECURITY.md`.


## Seguridad e infraestructura del VPS (2026-11-22)

### VPS-1 — Endurecimiento hecho (Ubuntu 24.04, un solo nodo k3s)
- SSH está configurado para entrada solo con llave y sin contraseña. La ubicación de llaves, alias,
  procedimientos de respaldo y recuperación de acceso están en el runbook privado de operaciones.
- fail2ban 1.0.2 (jail sshd, nftables, 5 fallos en 10 min = baneo 1 h creciente hasta 1 semana; ignora
  la IP de la oficina). Antes: ~9,000 intentos fallidos/día desde ~258 IPs; ningún acceso ajeno en el
  historial (wtmp desde enero + auth.log).
- Disco: de 118 GB (82 %) a 8.6 GB (6 %). Causa: 733 imágenes de storehub acumuladas (una por despliegue
  a staging) en containerd + 4 GB de journal. Se hizo `crictl rmi --prune` (necesita `--timeout 1200s`;
  con el default de 2 s se corta pero containerd sigue en segundo plano) y se limitó el journal a 1 GB
  (`/etc/systemd/journald.conf.d/size.conf`). Umbral de GC de imágenes del kubelet a 70 %/60 % en
  `/etc/rancher/k3s/config.yaml` (se aplica al reiniciar k3s). Las imágenes se acumularán otra vez con
  cada push a staging; con el umbral nuevo el kubelet limpia solo.
- No hay PHP ni servidores web en el host (PHP2Shell no aplica).

- Se usa una llave SSH por dispositivo para permitir revocación individual. El alta, la recuperación y el
  desbloqueo de accesos se documentan en el runbook privado, sin IPs ni comandos privilegiados en el repo.

### VPS-2 — Reinicio por kernel/libc6  ✅ HECHO (2026-11-22 20:56 hora de México)
- `kubectl drain` + reboot + `uncordon`. Kernel 6.8.0-147 -> 6.8.0-149, sin `reboot-required`. Caída medida
  por monitor cada 2 s: ~42 s por sitio (todos los pods listos a los ~30 s del uncordon). Después: 0 pods
  fallando, datos de prod intactos (5 tarjetas, 1 programa, 2 tenants, 28 migraciones), certificados
  válidos, Traefik sigue en `Local` e IP real llegando al API, fail2ban y SSH por llave activos, umbral GC
  del kubelet 70/60 aplicado (verificado en configz). Respaldo previo registrado en el runbook privado.
- Sigue pendiente (no urgente): 88 paquetes de noble-updates; k3s v1.34.3 -> v1.34.13.

### VPS-3 — Pendiente: firewall
- Revisar el estado actual del firewall del proveedor y restringir los puertos de administración a redes
  autorizadas. Los puertos, IPs y reglas concretas pertenecen al runbook privado. No habilitar un firewall
  en el host sin contemplar las redes de pods y servicios de k3s.

### VPS-4 — Pendiente: respaldos de Postgres
- No hay ningún CronJob de respaldo. Solo se han hecho copias manuales en el mismo VPS. Falta un respaldo
  automático con copia cifrada FUERA del VPS y una prueba de restauración. Seguimiento en SEC-016 de
  `SECURITY.md`; las ubicaciones reales se mantienen en el runbook privado.

### SEC-1 — Node 20 (EOL) -> Node 22 LTS (Node2Shell, CVE-2026-111497)  ✅ en staging (2026-11-22) / ⏳ falta prod
- Hecho: `node:22-alpine` en los 3 Dockerfiles, CI `node-version: '22'`, `engines >=22.23.4`, docs. Pods
  de staging (api y web) en Node 22.23.5; migración OK. Probado: tsc, API 213, web 24, build del web, y en
  staging login, programas, tarjetas, productos, tienda, registro, pkpass y Google.
- `branding.logoUrl`: el API solo descarga logos del origen de la plataforma (`lib/loyalty/logo-url.ts`):
  mismo esquema/host/puerto que LOYALTY_WEB_SERVICE_URL, sin redirecciones, `accept-encoding: identity`,
  5 s, solo `image/*`, máx 2 MB. Las rutas de programa rechazan logos externos con 400. Probado en staging:
  externo, metadatos de nube y servicio interno -> 400; imagen del storage propio -> 200 y el logo del
  pase es byte a byte esa imagen. Nota: el schema exige URL absoluta (`z.string().url()`), las rutas
  relativas dan "Invalid url".
- Hallado y corregido al verificar: "Agregar a Google Wallet" daba 500 en cualquier clase ya aprobada.
  Causa: cada alta hacía PATCH a la clase sin `reviewStatus`; Google exige `UNDER_REVIEW` (o `DRAFT`) en
  toda actualización (lo dicen los ejemplos oficiales google-wallet/rest-samples, demo-loyalty.js). Mientras
  la clase estaba en revisión funcionaba; al aprobarse, todas las altas nuevas fallaban. Las tarjetas ya
  guardadas no se afectaron. La clase de prod está APPROVED: prod muy probablemente falla hoy; no se probó
  en prod. Arreglo definitivo (patrón de Google), en staging desde de0c782:
  - El alta solo CREA la clase si falta; nunca la actualiza (`ensureClassExists`).
  - `syncGoogleClass`: GET, crear si falta, comparar nombre/programa/color/logo y PATCH con `UNDER_REVIEW`
    solo si cambió algo. Se ejecuta al guardar un programa (sin bloquear la respuesta; si Google falla, el
    programa se guarda igual y queda en el log) y al arrancar el API (todas las tiendas con lealtad).
  - Verificado en staging: al arrancar creó la clase que faltaba (boba gratis; Google la aprobó sola);
    cambiar el color en el panel actualizó solo ese campo y la clase siguió aprobada; el alta da 302.
- Siguiente (pendiente): prueba automática diaria (CronJob) que pida los enlaces de Apple y Google para una
  tarjeta de prueba en staging y prod y avise por correo (Resend) si fallan. Hoy no hay alertas: este fallo
  se encontró por casualidad. Ojo al separar el Issuer de staging: sus clases nuevas pueden empezar en
  revisión y esconder fallos que solo pasan con clases aprobadas (como este).
- Pendiente aparte (B5): el pase de Apple mete la imagen tal cual como `logo.png`; si es WebP (las imágenes
  de productos lo son) Apple podría no mostrarla. Convertir a PNG con sharp al construir el pase.

### SEC-2 — Dejar las imágenes `bitnamilegacy/*`  ✅ TERMINADO (2026-11-29)
- Motivo: los charts Bitnami (postgresql 16.2.1 / img 17.1.0, redis 20.3.0 / 7.4.1, minio 14.8.3 / 2024.10.29) usan
  imágenes `bitnamilegacy/*` sin parches. Las gratis de `bitnami/*` solo publican `latest`. MinIO comunitario está
  archivado (abril 2026): se reemplaza por Garage. Redis se reemplaza por la imagen oficial, sin conectarlo aún
  (usarlo para el límite de peticiones es ARCH-3, aparte).
- Reemplazos (`infra/applications/storehub/data-v2/index.ts`): `postgres:17.12-bookworm` (oficial), `dxflrs/garage:v2.5.0`
  (un nodo, puerto 9000 como MinIO), `redis:7.4.12-bookworm` (oficial). StatefulSets sin root, PVC con retención Retain.
  Corren junto a los Bitnami; `storehub:dataBackend` (legacy | v2) en el YAML del stack decide cuál usa la app.
- ⚠️ Postgres DEBE ser la variante Debian (bookworm), no Alpine: musl ordena el texto distinto que glibc (p. ej. "Zapato"
  antes que "arroz") y cambiaría ORDER BY y el orden de índices. Lo detectó la verificación del ensayo.
- Copia y verificación: `infra/applications/storehub/data-next/migrate-data.sh <ns> <legacy|v2> <legacy|v2> [--copy|--verify-only]`
  (pg_dump/psql de la v2 por red; rclone sync; huella = filas + md5 por tabla + secuencias, y rclone check). Frena si el
  origen está vacío. Sirve para la ida y el rollback.
- Fase 0 ✅: respaldos 2026-11-29 11:46 en Mac y VPS (ubicaciones en el runbook privado), sha256 verificado. Ensayo con datos de prod en un namespace aislado
  (ya borrado): prod -> v2 31 s, rollback v2 -> imágenes Bitnami 38 s, legacy -> v2 29 s, todo idéntico; pruebas negativas
  (fila alterada, archivo borrado + sobrante) detectadas; API v0.40.0 contra la copia = mismas respuestas que prod.
- Fase 1 ✅ staging (aa8a9c6): v2 arriba, la app sigue en legacy (verificado: DATABASE_URL y MINIO_ENDPOINT apuntan a los
  Bitnami, 0 conexiones de la app a v2). `migrate-data.sh` en staging real: 35 s, idéntico. ⏳ prod: los secretos y
  `dataBackend: legacy` ya están en `Pulumi.prod.yaml`; falta el tag (preview: 9 recursos nuevos, 0 cambios).
- Fase 2 ✅ staging (2026-11-29, 12:17-12:25, caída ≈8 min, casi todo el CI): API y web a 0, base legacy en solo
  lectura (`default_transaction_read_only`), copia verificada idéntica en 41 s, `dataBackend: v2` (83293c5), Job de
  migración contra v2 ("migrations applied", seed omitido), reabierto a mano (Pulumi no fija `replicas` y el HPA no
  escala desde 0: tras un despliegue con la app en 0 hay que hacer `kubectl scale ... --replicas=1`). Pruebas reales:
  login, lecturas, imagen existente, subir/servir/borrar imagen, crear/borrar producto, registro y escaneo de tarjeta,
  pases Apple y Google; 0 errores en el API. Después se APAGARON (réplicas 0) postgresql, redis-master y minio de
  staging para no duplicar servicios; sus PVC siguen Bound. Pulumi no los vuelve a encender (sin `refresh` no ve el
  cambio). Durante la ventana prod tuvo 7 de 80 lecturas sin 200 del monitor (timeout 4 s; xalli tarda 1.5-5 s) y el
  HPA del web de prod subió a 4 réplicas; sin reinicios ni errores. Causa probable: carga de CPU en el nodo.
- Staging SIN Bitnami (2026-11-29 12:45): `storehub:legacyDataServices: false` + `pulumi up` local (27 recursos
  borrados en 11 s, app intacta) y PVC huérfanos `data-postgresql-0` / `redis-data-redis-master-0` borrados a mano
  (los de StatefulSet no se borran solos). Ya no hay rollback a legacy en staging; la reversa es restaurar respaldo.
  Antes: esquema `public` de v2 dejado como el de fábrica y respaldo fresco de v2 en una ubicación
  privada (pg_dump + archivos planos del bucket, sha256).
- Siguiente (fase 2, ventana): API y web a 0 réplicas, base legacy en solo lectura, `migrate-data.sh ... legacy v2 --copy`,
  `dataBackend: v2`, desplegar, pruebas reales. Rollback: `migrate-data.sh ... v2 legacy --copy` + `dataBackend: legacy`.
  Retiro de los Bitnami (fase 5) solo con OK y tras 7 días en prod: ojo, sus PV tienen reclaimPolicy Delete.
### ARCH-1 — Worker + cola (BullMQ) para trabajo asíncrono
- Hoy todo corre en línea en el API: `sharp`, correos (Resend), push de Apple y PATCH de Google por
  tarjeta (`InlinePushDispatcher`, con pausa `LOYALTY_PUSH_RATE_*`).
- Cuándo vale la pena: campañas a cientos o miles de tarjetas (una petición larga, sin reintentos si
  el pod se reinicia) y el motor de campañas programadas. Para CronJobs simples no hace falta.
- Requiere Redis (ARCH-3). La interfaz `PushDispatcher` ya está pensada para cambiar a una cola.

### ARCH-2 — Aislamiento entre tiendas solo en la aplicación (sin RLS)  ⚠️ seguridad
- El spec original prometía Row-Level Security. No existe ninguna política (0 en migraciones); cada
  query filtra por `request.tenant.id` en el código. Un `where` olvidado en una ruta nueva expondría
  datos de otra tienda. La app se conecta como `postgres` (superusuario: RLS no aplicaría de todos
  modos sin un rol aparte).
- Opciones: (a) RLS + rol de app sin superusuario + `set_config('app.tenant_id')` por petición (cambio
  grande: todas las queries, transacciones y el pool); (b) más barato: pruebas automáticas que
  verifiquen que cada ruta admin filtra por tenant, y un rol de BD sin superusuario.

### ARCH-3 — Redis casi sin uso; propuesta: store compartido de límites de peticiones
- Desplegado en staging y prod desde junio. Primer uso (rama `feat/loyalty-card-types`, D13): el límite de códigos de tarjeta
  no válidos por cajero (`apps/api/src/lib/redis.ts`, `lib/loyalty/code-guard.ts`), que falla abierto si Redis no responde.
  El resto de los límites sigue en memoria.
- Problema real que resolvería: los contadores de `@fastify/rate-limit` viven en memoria de cada pod
  (prod 2-6 réplicas), así que los topes (login 10/15 min por cuenta, 30/15 min por IP; registro 60/h;
  recuperación 30/h) son hasta N veces más altos. Nota: el límite de login por IP usa un limitador
  propio (`createWindowLimiter`) que tampoco se comparte.
- Usos secundarios: simulador de Point en staging (permitiría >1 réplica) y la cola de ARCH-1.
- Decidir junto con SEC-2 (si se mantiene, imagen oficial `redis` o Valkey, no Bitnami).

### ARCH-4 — Dominios propios desde el panel
- Hoy: a mano en `storehub:customDomains` del stack de Pulumi + despliegue. El spec preveía que la API
  creara el Ingress al registrar el dominio. Bajo volumen de tiendas: no urge.

- Plan de prod: cambios solo de infra, ensayo de copia, ventana con app detenida y base en solo lectura,
  migración verificada y pruebas reales. Los comandos, contextos y nombres de recursos están en el runbook
  privado. El retiro de servicios antiguos requiere respaldo y confirmación del propietario.
- PROD migrado (2026-11-29 12:52-12:55, caída ≈3 min):
  respaldo previo en ubicaciones privadas de Mac y VPS: pg_dump, tar de MinIO y
  25 archivos planos. Fase 1 (9 recursos creados), ensayo (33 s idéntico), sin actividad (última venta 03:32, 0 cajas
  abiertas), app a 0, base en solo lectura, copia idéntica en 30 s, `dataBackend: v2`, app api=2 web=2.
  Pruebas por los dominios reales: info, 108 productos y 13 categorías (= antes), los 22 archivos referenciados en BD
  servidos 200, 3 PDFs, pase Apple, escritura en BD (transacción revertida) y en Garage (put/delete), 0 errores en el API.
  Bitnami de prod APAGADO (réplicas 0), sus PVC siguen Bound. Falta: borrarlos (`legacyDataServices: false` +
  PVC huérfanos `data-postgresql-0`, `redis-data-redis-master-0`), con OK del usuario.
- Bitnami de prod BORRADO (2026-11-29 13:02): respaldo de v2 con la venta de prueba del usuario en
  ubicaciones privadas de Mac y VPS, `legacyDataServices: false` + despliegue local (27 borrados,
  app intacta) y PVC huérfanos borrados. 0 imágenes bitnami en el cluster. El usuario verificó login, POS y una venta.
- Limpieza ✅ (2026-11-29): borrados `helm/index.ts`, la opción `dataBackend`/`legacyDataServices`, los secretos
  `postgresPassword`/`redisPassword`/`minioRootPassword` de ambos stacks y `data-next/migrate-data.sh` (queda en git:
  commit 0a51ed7, útil como guía de copia+verificación). Preview: 0 cambios en recursos en ambos stacks.
- Nombres genéricos ✅ (2026-11-29): variables `MINIO_*` → `STORAGE_*` (endpoint, puerto, SSL, llaves, bucket),
  `minioClient` → `storageClient`, script `scripts/cleanup-storage-orphans.ts`; `MINIO_PUBLIC_URL` eliminado (nadie lo
  leía). Se conserva la librería npm `minio` (cliente S3 genérico, mantenido). `ensureBucket` ya no fija política de
  bucket: Garage no implementa PutBucketPolicy y los archivos siempre se sirven por el API.
- docker-compose ✅: Garage (`docker/garage.dev.toml`, llaves de desarrollo fijas y públicas) en lugar de MinIO, y
  Postgres 17.12-bookworm / Redis 7.4.12 como el cluster. Probado en un pod temporal (healthcheck, bucket, put/stat/
  remove con el cliente de la app); no se probó `docker compose up` completo (sin Docker en la Mac). Un volumen
  `postgres_data` local de Postgres 16 no arranca con 17: borrarlo (`docker compose down -v`) o restaurar un dump.


## Lealtad — contador de sellos y QR corto (2026-11-30, en staging; falta prod)
- Sellos: con meta de recompensa de 1 a 10 puntos la tarjeta muestra estrellas (cada punto = un sello). Al
  completar la meta, "Recompensa lista" y el contador reinicia (solo visual: el saldo no cambia; el canje resta la
  meta). Meta >10 o sin meta: solo el número. Colores configurables en el programa (fondo, círculos, estrella
  ganada, pendiente; por defecto crema/dorado como la tarjeta anterior de Xalli).
  - Apple: imagen `strip` 375x123 pt (@1/2/3x) detrás del área principal; los puntos pasan a "SELLOS x de N".
  - Google: `heroImage` por tarjeta desde `/api/public/loyalty/stamps/:programId/:sellos.png?v=<hash colores>`.
  - Lógica y dibujo compartidos en `packages/schemas/src/loyalty-stamps.ts` (el panel y el servidor dibujan igual).
- QR: `loyalty_cards.member_code` (8 caracteres Crockford base32, migración 0028 con backfill). QR 21x21 en vez de
  29x29. iPhone sin texto bajo el QR; Android muestra el código (Google siempre imprime algo ahí). El escaneo acepta
  el código (normaliza minúsculas, guiones, O/I/L) o el UUID de pases anteriores.
- Cambiar nombre, meta, recompensa o colores del programa re-emite las tarjetas activas (`refreshProgramCards`,
  misma pausa que campañas). Tras desplegar, las tarjetas existentes se re-emitieron a mano en staging (5).
- Frente de la tarjeta (2026-11-30, 598ff28), una sola regla para todas: contador hacia el próximo premio
  ("SELLOS x de N" o "PUNTOS x de N" si la meta es >10) + "PREMIOS" acumulados (`rewardProgress`). Sin meta: solo
  PUNTOS. Premio y nombre del cliente van al reverso (iPhone) / detalles (Google, campos nativos loyaltyPoints y
  secondaryLoyaltyPoints). Avisos: iPhone según el último movimiento (`PassData.lastMovement`): "¡Ganaste un premio!"
  al cruzar la meta, "Llevas x sellos" en escaneos normales, nada en canjes/ajustes; Android: mensaje de Google con
  aviso solo desde el escaneo que cruza la meta (`prizeEarned`). Probado en staging con una tarjeta de prueba
  (registro, ajuste, escaneo que cruza, canje) y el objeto real de Google.
- Ícono de los sellos seleccionable (33): Phosphor Icons fill (MIT) + "cup-soda" de Lucide (ISC, de línea), copiados
  como datos en `packages/schemas/src/stamp-icons.ts` con el aviso de licencia; regenerar con
  `scripts/generate-stamp-icons.mjs`. `branding.stampIcon` validado contra la lista (z.enum). Panel sin barras de
  desplazamiento y vista previa con selector Apple (por defecto) / Android.
- ✅ En prod v0.42.0 (2026-11-30): migración 0028 (6/6 códigos únicos), 6 tarjetas re-emitidas (8 registros de iPhone
  notificados; ninguna tarjeta de prod está guardada en Google Wallet todavía). Respaldo previo en ubicaciones
  privadas de Mac y VPS.
- Layout del panel: `<main>` con `overflow-x-clip` (antes `overflow-auto` rompía `position: sticky` en todo el panel).
- No verificado: aspecto real en un Android con nuestra tarjeta (la doc de Google confirma posición y tamaño).


### E2E local: límites de peticiones en memoria (2026-12-04)
- Correr `pnpm e2e` varias veces en menos de una hora desde localhost choca con el límite de inscripciones (60/h por
  IP) y el general (600/min): HTTP 429. Hoy se resuelve reiniciando el API (`docker compose restart api`).
- Opción: un factor de escala de límites solo para desarrollo (variable de entorno con valor por defecto 1), o los
  contadores en Redis (ARCH-3) con un prefijo por stack. Es de seguridad: lo decide quien lleva SECURITY.md.

### node_modules versionados por error (corregido 2026-12-04)
- El repo tenía 18 archivos de `packages/*/node_modules` versionados (enlaces de pnpm). Se quitaron del índice y
  `.gitignore` ignora `**/node_modules/`. Tras traer el cambio, cada carpeta de trabajo debe correr `pnpm install`.

### Caché de Docker en CI por imagen (2026-12-04)
- El build pasó de ~4 a ~7 min. Causa: las tres imágenes usaban la misma caché `type=gha` sin `scope`, así que una pisaba
  el índice de las otras; con `mode=max` la caché llegó a 10.7 GB (límite de GitHub: 10 GB) y GitHub la purgaba sola.
  La web reinstalaba dependencias y recompilaba aunque no cambiara.
- Arreglo: `scope=api|web|migrate` en `.github/workflows/build.yml` y caché vieja de buildkit borrada una vez.

### HPA, PDB y recursos (2026-12-04)
- El HPA de web escalaba a 4-6 réplicas en cada despliegue: el arranque de un pod nuevo pasa del 70% de su request
  (50m) y cada pod nuevo volvía a subir el promedio (ciclo). Ahora el HPA de API y web sube solo si la CPU sigue alta
  3 min, de a 1 pod por minuto, y baja de a 1 por minuto tras 5 min (`behavior` en `kubernetes/index.ts`).
- Despliegues sin bajar réplicas listas: `maxSurge: 1, maxUnavailable: 0` en API y web.
- PDB `maxUnavailable: 1` para API y web solo donde `minReplicas >= 2` (prod). Protege desalojos voluntarios
  (drain); con un solo nodo, un drain igual saca todo.
- Recursos: request del API en prod 100m → 50m (límite 300m), worker con recursos propios 25m/200m
  (`containers.worker`, opcional), límite del API en staging 300m → 250m.
- 2026-12-04 21:2x: límites de CPU subidos (API 600m, web 500m, staging y prod). Entre 21:09 y 21:13 los pods de web
  de prod, con 200m, no contestaron su sonda de salud en 3 s (sin CPU); hubo peticiones sin respuesta.

### PDFs públicos: caché y peso (2026-12-04)
- Causa de "subí otro archivo con el mismo nombre y se sigue viendo el viejo": la ruta `/t/:slug/:doc.pdf` de la web
  hacía `fetch` al API con la caché de datos de Next 14 (por defecto guarda la respuesta, hasta 2 MB, en cada pod hasta
  que se reinicia). Arreglo: `dynamic = 'force-dynamic'` + `cache: 'no-store'`, y revalidación por ETag
  (`If-None-Match` → 304). Prueba e2e `apps/api/e2e/documents.e2e.test.ts` (reproduce el defecto con la imagen de producción).
- El API ahora responde 304 antes de abrir el archivo y manda `Content-Length` (progreso de descarga en el navegador).
- `menu.pdf` de Xalli: 6.5 MB → 0.6 MB (Ghostscript 150 dpi + qpdf linealizado, mismo texto y diseño). 3-8 s → ~1.5 s.
  Original respaldado en `~/storehub-backups/20261204-2211-prod-menu-pdf-original/` (y VPS).
- Pendiente: los documentos `flyer` y (si no lo tiene) otros subidos antes de que existiera `content_hash` no mandan
  ETag; se rellenan al volver a subir el archivo. Pendiente también: optimizar el PDF al subirlo (Ghostscript en la
  imagen del API, ~50 MB más) o avisar en el panel cuando pese más de ~1 MB.

### Pases de Wallet: costo medido y capacidad (2026-12-05)
- Con límites de CPU del API en 600m, firma nativa y cachés: pase de Apple = ~150 ms de CPU y ~260 ms dentro del
  servidor (desde fuera ~0.9-1.0 s, de los cuales ~0.35-0.4 s son conexión/TLS); enlace de Google = ~80 ms de CPU,
  1.2-2.1 s desde fuera. En frío (primera solicitud tras reiniciar el API): ~5 s para Apple.
- Uso real en prod: ~1-3 tarjetas nuevas y ~6 escaneos al día (las 301 del 3-dic fueron la importación), 9 tarjetas con
  iPhone (12 dispositivos). Cada escaneo con push hace que cada dispositivo pida el pase y el API lo arme completo.
- Un pod del API (600m) sostiene ~3 pases/s. El riesgo no es el volumen diario sino las ráfagas (evento con muchos
  alta de tarjetas a la vez, campaña masiva): 100 pases simultáneos ≈ 15 s de CPU.
- (1) Precalentamiento al arrancar: HECHO en staging (`6b5bd58`). `lib/loyalty/warmup.ts` arma pases sintéticos (sin datos
  de clientes, nada se guarda) antes de `listen`: uno base y, por programa activo, 0 sellos y los de bienvenida. Nunca
  lanza; tope de 25 s. Log `wallet warm-up listo` con pases, programas y ms. Medido en staging (pods reales, 600m):
  primer pase en un pod nuevo 1.3-3.0 s → ~1.0-1.1 s (reinicio y réplica nueva por escalado); el pod tarda 5-10 s más
  en estar listo (6-7 s → 13-22 s), dentro del margen de la startupProbe (60 s). Pase ya caliente: 90-590 ms.
  `lib/loyalty/slow-log.ts`: warning `wallet: operación lenta` si un pase tarda > 1.5 s (visible con LOG_LEVEL=warn).
- Ideas, en orden: (1) precalentar al arrancar (renderizar las tiras de los programas activos y firmar un pase de
  prueba) para quitar los ~5 s del primer pase tras cada despliegue; (2) caché corta del `.pkpass` por tarjeta+estado
  para las consultas repetidas de Apple; (3) generar en el worker al crear/cambiar la tarjeta (opción B) solo si las
  métricas muestran saturación del API por pases.
