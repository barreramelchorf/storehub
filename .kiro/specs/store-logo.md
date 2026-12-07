# Logo de la tienda (subida desde el panel)

Estado: IMPLEMENTADO con las decisiones de la sección 8 (algunas cambian lo propuesto arriba; manda la sección 8).
Rama: `feat/store-logo`. Sin migración (el logo vive en `tenants.config.branding.logoUrl` y
`loyalty_programs.branding.logoUrl`, que ya existen).

## 1. Qué hay hoy (verificado leyendo el código en `main`)

`branding.logoUrl` solo se pone por API (no hay pantalla ni endpoint de subida de logo).

| Lugar | Archivo | Qué hace con el logo |
|---|---|---|
| Resolución programa → tienda | `apps/api/src/lib/loyalty/pass-builder.ts` (`resolveProgramPassData`) | `logoUrl = programa ?? tienda` |
| Tarjeta Apple | `apps/api/src/lib/loyalty/apple-pass.ts` (l.71-74) | Baja el logo por HTTP a la propia API (`fetchLogoBuffer`) y lo usa SIN redimensionar como `icon.png`, `icon@2x.png`, `logo.png`, `logo@2x.png`. No hay `@3x`. Un logo no cuadrado se recorta/estira como icono. Si la descarga falla, cae en silencio al dibujo de sello. |
| Clase Google | `apps/api/src/lib/loyalty/google-pass.ts` (`resolveClassImages`, `classFieldsDiffer`) | `programLogo` = `absoluteImageUrl(logoUrl)` (cualquier http(s) se pasa tal cual) o el sello de respaldo publicado con `wallet-assets.ts`. |
| Imágenes por contenido | `apps/api/src/lib/loyalty/wallet-assets.ts` (`publishPng`, `assetKey`) | SHA-256 del PNG → `loyalty-assets/<hash>.png`. Hoy solo para el sello de respaldo y el hero. |
| Regla anti-SSRF | `apps/api/src/lib/loyalty/logo-url.ts` | Solo URLs del origen de la plataforma; sin redirecciones; máx. 2 MB; 5 s. |
| Validación al guardar programa | `apps/api/src/routes/loyalty-admin.ts` (POST/PUT programa y PUT `/program`) | `logoUrlProblem` rechaza URLs externas. |
| Aviso de cambios | `loyalty-admin.ts` `passLookChanged` | Compara `branding` del programa (JSON). Si cambia: `syncGoogleClassSafely` + `pushDispatcher.refreshProgram` (job `programRefresh` del worker → `refreshProgramCards`). |
| Respuesta pública de inscripción | `apps/api/src/routes/loyalty-public.ts` (l.130) | `logoUrl: programa ?? tienda`. |
| Página de registro | `apps/web/src/app/t/[slug]/loyalty/page.tsx` (l.48) | Muestra `<img>` con el logo. No tiene favicon. |
| Vista previa | `apps/web/src/app/t/[slug]/admin/loyalty/PassPreview.tsx` (l.66) | `programa || tienda`; Apple y Google. |
| Tienda pública | `apps/web/src/app/t/[slug]/page.tsx` y `app/page.tsx` (dominio propio) | NO muestran logo; solo `<h1>{name}</h1>`. Metadata solo título/descr. |
| Layout raíz | `apps/web/src/app/layout.tsx` | Solo `title`. No hay favicon ni `apple-touch-icon`. `admin/layout.tsx` es `'use client'` (no puede exportar `metadata`). |
| Configuración | `apps/web/.../admin/settings/page.tsx` | No tiene campo de logo. |
| Subida de imágenes de producto | `apps/api/src/routes/upload.ts` + `plugins/storage.ts` + `routes/storage.ts` | multipart → sharp → Garage; se sirve en `/api/public/storage/*` con `Cache-Control: immutable`. |
| Punto de venta | (ningún uso de `logoUrl`) | No se toca. |

### Hallazgos que cambian el diseño

1. **Guardar Configuración borra el logo.** `settings/page.tsx` envía `config.branding = { primaryColor, secondaryColor }`
   y `PUT /api/admin/settings` reemplaza todo `config`. Cualquier guardado de Configuración elimina `branding.logoUrl`
   (y también cualquier otro campo de `branding` que no sea de color). Si Xalli ya tiene `logoUrl` por API, el primer
   guardado desde el panel lo quita y las tarjetas se re-emitirían con el sello. A verificar en producción (solo lectura, por el integrador).
2. **`PUT /api/admin/settings` no valida `branding.logoUrl`.** El programa sí pasa por `logoUrlProblem`; la tienda no. Hoy
   `absoluteImageUrl` mandaría esa URL a Google tal cual.
3. **Cambiar el logo de la tienda no re-emite tarjetas hoy.** `passLookChanged` solo mira el programa. Los cambios de
   color/nombre de la tienda se reflejan en Google solo en el próximo `syncAllGoogleClasses` (arranque de la API), y en
   Apple solo cuando la tarjeta se vuelve a generar por otra causa.
4. **Apple se descarga el logo por HTTP a sí misma en cada pase.** Si esa petición falla una vez, el pase sale con el sello
   y el teléfono lo recibe en la próxima re-emisión: un parpadeo de logo para clientes reales.

## 2. Diseño

### 2.1 Subida y almacenamiento

- `POST /api/admin/branding/logo` (tienda) y `POST /api/admin/loyalty/programs/:id/logo` (programa): multipart, mismo patrón
  que `upload.ts` (`request.file()`, `ensureBucket`, `storageClient.putObject`). `DELETE` en ambos.
- El servidor NO confía en el `mimetype` ni en la extensión: `sharp(buf).metadata()` debe dar `png | jpeg | webp`.
  SVG, GIF, HEIC, PDF, etc. → 400 en español. Límite propio de 5 MB (el límite global de multipart es 50 MB; se lee con tope y se corta).
- `sharp` con `limitInputPixels` (40 MP) contra bombas de descompresión; `.rotate()` (EXIF); a sRGB; se descartan metadatos/ICC;
  WebP animado: primer cuadro.
- Se guarda UN maestro normalizado: PNG con alfa, ajustado "inside" a 1024×1024 sin agrandar.
  Ruta: `tenants/<tenantId>/logo/<sha256-32>/master.png` (nombre por contenido, como `wallet-assets.ts`).
  Mismo archivo subido dos veces = misma URL. Archivo nuevo = URL nueva.
- Derivados generados al subir, con la misma carpeta: `icon-32.png`, `icon-180.png` (favicon y `apple-touch-icon`).
- `logoUrl` guarda la URL relativa del maestro (`/api/public/storage/tenants/<id>/logo/<hash>/master.png`). Los derivados se
  deducen del nombre; si la URL no sigue ese formato (logos viejos puestos por API) se usa la URL tal cual.
- Los archivos viejos NO se borran al cambiar (pases, cachés de Google y navegadores pueden seguir apuntando al anterior).
  Son pocos KB; la limpieza sería manual, como `cleanup-wallet-assets.ts`.

### 2.2 Dónde se guarda la URL (sin carreras)

- Tienda: endpoint propio con actualización atómica de `config` (`jsonb_set` sobre `branding.logoUrl`), no lectura-modificación-escritura.
- `PUT /api/admin/settings`: conserva el `branding.logoUrl` actual del servidor (el cuerpo no lo controla) y valida cualquier otro campo
  con `logoUrlProblem` + que el path sea de este `tenantId`. Esto corrige los hallazgos 1 y 2.
- Programa: la subida solo devuelve la URL; el formulario del programa la guarda con su botón existente (vista previa antes de
  guardar). Los avisos a Apple/Google siguen siendo los de hoy (`passLookChanged`).

### 2.3 Qué se ve dónde

- **Apple** (`apple-pass.ts`, cambio acotado a las líneas 71-74): se leen los bytes del maestro directo del almacenamiento
  (caché LRU por hash; evita el bucle HTTP y el parpadeo del hallazgo 4). URLs que no son del maestro siguen por `fetchLogoBuffer`.
  Se generan con sharp: `logo.png` 160×50 pt a @1x/@2x/@3x (480×150 máx., `contain`, transparente, conserva proporción: un logo ancho
  no se recorta) e `icon.png` cuadrado a @1x/@2x/@3x con el tamaño que ya usa el sello (`APPLE_ICON_PT`), sobre el color de la tarjeta
  (un icono transparente se ve negro en notificaciones: pasó el 2026-12-02).
  Doc Apple: "Images are scaled (preserving aspect ratio) to fill this allotted space … cropped"; icon 29×29 pt; logo 160×50 pt.
  Nuevo módulo `logo-images.ts` con estas funciones, para no engordar `card-visuals.ts` (la otra sesión toca `apple-pass.ts`).
- **Google** (`resolveClassImages`): `programLogo` = PNG 660×660, logo ajustado dentro del 70 % central (margen 15 % por lado) sobre fondo
  lleno, publicado con `publishPng` de `wallet-assets.ts` (reutilizado tal cual: hash, Garage, limpieza existente). Doc Google: PNG, mínimo
  660×660, 1:1, Google lo enmascara en círculo, margen 15 %, no pre-enmascarar.
  Fondo: color de la tarjeta si el logo es transparente; si es opaco (JPEG), el color de su esquina, para que no aparezca un cuadro blanco.
- **Tienda pública** (`t/[slug]/page.tsx` y `app/page.tsx` con dominio propio): `<img>` del logo en el encabezado (sin logo = igual que hoy).
- **Favicon y apple-touch-icon**: nuevo `app/t/[slug]/layout.tsx` (servidor) con `generateMetadata` → `icons`. Cubre tienda, registro de
  lealtad y panel (las páginas hijas conservan su propio título). Para dominio propio (`app/page.tsx`), `icons` en su `generateMetadata`.
  Sin logo: no se agrega nada (hoy no hay favicon).
- **PassPreview**: ya usa `programa || tienda`; se agrega un recuadro de subida y se muestra el resultado ahí.

### 2.4 Al cambiar o quitar el logo

| Cambio | Acción |
|---|---|
| Logo de programa (guardar formulario) | Ya ocurre: `syncGoogleClassSafely` + `refreshProgram` por `passLookChanged`. |
| Logo de tienda | Nuevo: para cada programa del tenant SIN logo propio (los que heredan): `syncGoogleClassSafely` + `pushDispatcher.refreshProgram`. Solo si el módulo de lealtad está activo. Programas con logo propio no se tocan. |
| Quitar logo | Igual que arriba; los pases pasan al sello de respaldo. Aviso previo con `ConfirmDialog`. |

- Re-emisión silenciosa: Apple solo notifica en pantalla cuando cambia un campo con `changeMessage` (ver `apple-pass.ts`); el logo no lo es.
  No se agrega ningún campo al pase. Verificado por lectura del código; NO verificado en teléfonos reales.
- `syncGoogleClass` ya hace PATCH con `reviewStatus: UNDER_REVIEW` (requisito de Google al actualizar una clase aprobada: "When updating an
  already approved class you should keep setting this field to underReview"; la plataforma la vuelve a `approved`). Se agrega: tras un PATCH que
  cambió `programLogo`, un GET de la clase y registro en el log del `reviewStatus`; si no es `APPROVED`/`UNDER_REVIEW` se registra un error. Es
  observabilidad, no bloquea nada. Con Google real: NO verificable en Compose.
- `classFieldsDiffer` ya compara `programLogo`: un logo nuevo = URL nueva = PATCH; el mismo logo = sin llamada.

### 2.5 Permisos (validados en el servidor, no solo en la interfaz)

- Logo de la tienda: `settings.manage` (hoy solo administrador). La UI vive en Configuración.
- Logo del programa: `loyalty.manage` (administrador y gerente). La UI vive en Lealtad → Programa.
- Cajero, almacenista, cajero_almacenista: ninguno. Se prueba 403 con cada rol.
- Cada endpoint acota por `request.tenant.id` (el `tenantId` sale del token, nunca del cuerpo). El programa se busca con `tenant_id`.
- Limitación de tasa en las subidas (como `STORAGE_LIMIT`/rate-limits existentes) y evento de auditoría si el módulo de auditoría lo permite sin migración.

## 3. Casos especiales (regla del dueño: analizados antes de programar)

| # | Caso | Decisión |
|---|---|---|
| 1 | Guardar Configuración borra el logo | El servidor conserva `logoUrl` en `PUT /settings` (2.2). Prueba: subir logo → guardar Configuración → el logo sigue. |
| 2 | Dos administradores suben a la vez | Escritura atómica; gana la última; ambos archivos quedan en almacenamiento. |
| 3 | Mismo archivo otra vez | Mismo hash → misma URL → sin cambio de pase ni re-emisión. |
| 4 | Archivo falso (SVG renombrado a .png, texto, HTML) | `sharp` falla → 400. Nunca se sirve el original: solo el PNG re-codificado. |
| 5 | Imagen enorme en píxeles / 5 MB+ / 0 bytes (iCloud) | Mensajes en español distintos; mensaje del 0 bytes igual al de productos. |
| 6 | Imagen chica (<256 px) | Rechazar. Entre 256 y 659 px: aceptar con aviso "se verá borrosa en Google Wallet" (Google pide 660). |
| 7 | Logo ancho (3:1) | Apple: ocupa todo el ancho de 160×50. Google: queda dentro del círculo con márgenes. Vista previa lo muestra. |
| 8 | Logo oscuro sobre tarjeta oscura | No se corrige solo; la vista previa lo deja ver antes de guardar. |
| 9 | JPEG sin transparencia | Apple `logo.png` queda con su recuadro; aviso en la UI sugiriendo PNG transparente. Google usa el color de esquina. |
| 10 | Falla de descarga/lectura del logo al armar un pase | Para maestros propios se lee del almacenamiento con caché. Si aun así falla en una re-emisión masiva: el trabajo reintenta (`refreshProgramCards` ya falla y reintenta), no emite pases con sello por error. |
| 11 | Deploy gradual (pods viejos y nuevos) | La URL es un texto: pods viejos la sirven y la leen igual (`/api/public/storage/*` existe en todas las versiones). Riesgo: un pod viejo recibiendo `PUT /settings` sin conservar logo; ventana corta, se documenta. |
| 12 | Dominio propio (xalli.top) | URL relativa funciona si el Ingress manda `/api/*` al API (las fotos de producto ya dependen de eso). Prueba con `Host` de dominio propio en Compose; en producción el integrador verifica. |
| 13 | Tenant sin módulo de lealtad | Logo de tienda, favicon y encabezado funcionan; no se encola nada de Apple/Google. |
| 14 | Programa con logo propio y se cambia el de la tienda | No se re-emite ese programa. |
| 15 | Quitar logo del programa con logo de tienda | Pasa a heredar el de la tienda; re-emisión por `passLookChanged`. |
| 16 | Logos viejos puestos por API (sin carpeta de derivados) | Siguen funcionando: favicon/icono usan la URL original; Apple redimensiona al armar el pase. |
| 17 | Caché de favicon del navegador | La URL cambia con el contenido. |
| 18 | Fallo de Google al sincronizar la clase | Como hoy: se registra, no rompe el guardado, el arranque de la API reintenta. |
| 19 | Costo de re-emisión | Una cola por programa (job existente), reintentos y parada ordenada ya implementados. |
| 20 | Datos personales | El logo no contiene datos de clientes; no se registran nombres de archivo ni URLs firmadas en logs. |

## 4. Reutilización (y lo que NO se reutiliza)

| Pieza | Uso |
|---|---|
| `plugins/storage.ts` (`storageClient`, `ensureBucket`, `getPublicUrl`) y `routes/storage.ts` | Reutilizados tal cual para guardar y servir. |
| Patrón de `upload.ts` (multipart + sharp) | Mismo patrón. **Endpoint nuevo**, no se extiende `upload.ts` porque está atado a `products/:id`, convierte a WebP 800 px y borra imágenes del producto. Se comparte con una función pequeña `readUploadedImage` solo si no obliga a tocar `upload.ts`. |
| `wallet-assets.ts` (`publishPng`, caché de URL, limpieza) | Reutilizado para el logo de Google. |
| `logo-url.ts` (`logoUrlProblem`, `fetchLogoBuffer`) | Reutilizado para validar entradas y para logos que no son del maestro. **No** se usa `fetchLogoBuffer` para los maestros propios (se leen del almacenamiento): evita el bucle HTTP del hallazgo 4. |
| `syncGoogleClassSafely`, `pushDispatcher.refreshProgram`, `passLookChanged` | Reutilizados. Solo se agrega un llamado para el logo de tienda (2.4). |
| `ConfirmDialog` / `useConfirmDialog` | Para "Quitar logo" y "Cambiar logo de la tienda (se actualizarán las tarjetas)". Nada de `alert()`/`confirm()`. |
| `PassPreview.tsx` | Vista previa; no se crea otra. |
| NO reutilizado | Un componente de subida: hoy la subida de producto está dentro de `inventory/page.tsx`, no hay componente compartido. Se crea `LogoUploader.tsx` (botones ≥ 40 px) y se usa en Configuración y en Lealtad → Programa. Extraerlo de inventario sería un refactor fuera de alcance. |

## 5. Archivos que se tocarían

Nuevos: `apps/api/src/lib/branding/logo-image.ts` (validar/normalizar/guardar), `apps/api/src/lib/loyalty/logo-images.ts` (tamaños Apple/Google),
`apps/api/src/routes/branding.ts`, `apps/web/src/components/LogoUploader.tsx`, `apps/web/src/app/t/[slug]/layout.tsx`, pruebas.
Existentes (cambios acotados, la otra sesión toca `apple-pass.ts`, `google-pass.ts` y Lealtad): `apple-pass.ts` (≈6 líneas),
`google-pass.ts` (`resolveClassImages` + log de `reviewStatus`), `settings.ts` (conservar/validar logo), `loyalty-admin.ts` (nada o una línea),
`settings/page.tsx`, `admin/loyalty/page.tsx` (formulario del programa), `PassPreview.tsx` (solo si hace falta), páginas de tienda.

## 6. Requisitos de las plataformas (fuentes)

- Apple, *PassKit Package Format → Images Fill Their Allotted Space*: logo 160×50 pt ("in most cases narrower"), icon 29×29 pt, escala
  preservando proporción y recortando lo que sobre. https://developer.apple.com/library/archive/documentation/UserExperience/Conceptual/PassKit_PG/Creating.html
- Google, *Brand guidelines → Logos*: PNG, mínimo 660×660, 1:1, enmascarado circular, margen 15 %, no pre-enmascarar; `programLogo` es obligatorio.
  https://developers.google.com/wallet/retail/loyalty-cards/resources/brand-guidelines
- Google, *LoyaltyClass* (`programLogo`, `reviewStatus`): actualizar una clase aprobada exige seguir enviando `underReview`.
  https://developers.google.com/wallet/retail/loyalty-cards/rest/v1/loyaltyclass
- No encontré en la documentación un límite de peso para la imagen de Google ni de Apple; los límites de 5 MB / 1024 px son nuestros.

## 7. Plan de pruebas

Unitarias: validación de formato/tamaño/píxeles, normalización, hash estable, tamaños Apple (@1x/@2x/@3x) y Google (660, margen), `PUT /settings`
conserva el logo, permisos por rol. E2E en Compose (`pnpm e2e`): subir → leer por `/api/public/storage/...`, cambiar, quitar, archivo falso, 403,
`.pkpass` con `POINT_MOCK`/certificados de prueba si hay (si no, solo el armado de imágenes), payload de la clase Google (sin llamar a Google).
Navegador (imagen de producción, puppeteer-core): subir, tienda, favicon/`apple-touch-icon` en el HTML, vista previa, cambiar, quitar, inválido,
cajero sin permiso, recarga de cada sección sin "Cargando...", cierre de sesión y otro usuario.
No verificable en Compose: Apple Wallet real, Google Wallet real (aprobación de la clase), notificaciones en teléfonos, Ingress de dominio propio real.

## 8. Decisiones del dueño y cómo quedó

| # | Decisión | Resultado |
|---|---|---|
| 1 | Tienda: `settings.manage`; programa: `loyalty.manage` | Igual. `POST /api/admin/branding/logo` y `POST /api/admin/loyalty/logo`. |
| 2 | El logo de la tienda se aplica con "Guardar cambios" de Configuración | Subir solo guarda el archivo; `PUT /api/admin/settings` lo asocia. Pregunta con `ConfirmDialog` si hay lealtad. La pantalla manda `logoUrl` solo si el admin lo tocó. |
| 3 | Mínimo 660 px, y el servidor reduce las grandes | Mínimo 660 px en el lado LARGO (un logo ancho de 800×200 cabe). Máximo 10 MB, 40 MP; el maestro se reduce a 1024 px. Sin aviso intermedio. |
| 4 | Logo Apple transparente; icono y Google sobre el color de la tarjeta | Igual; si el logo es opaco usa el color de su esquina. |
| 5 | `PUT /settings` conserva el logo y solo acepta archivos subidos por esa tienda | Igual. Ausente = se conserva; `null`/vacío = se quita; otro valor = debe ser un archivo de esa tienda que exista, o el mismo URL que ya tenía (logos viejos). |
| 6 | Conservar un tiempo y luego borrar | Los archivos sin referencia (tienda o programas) se borran a los 7 días, al subir o guardar (`pruneUnusedLogos`, solo bajo `tenants/<id>/logo/`). Las imágenes de Google (`loyalty-assets/`) siguen con su script manual. |
| 7 | Re-emitir los programas que heredan | Igual (`onStoreLogoChanged`). |

Diferencias con las secciones anteriores: no hay endpoints `DELETE` (quitar = guardar sin logo); la subida del programa no recibe el id del programa.
Sin migración. `programLogoSchema.logoUrl` acepta ahora la ruta relativa `/api/public/storage/...` además de URLs absolutas.
