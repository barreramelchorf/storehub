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

---

# 9. Recorte del logo y textos para dueños de tienda (PROPUESTA, esperando decisiones)

Estado: nada programado. Rama `feat/store-logo` ya está sobre `origin/main` (a7ea123, incluye lo de la sección 1-8 integrado por Kiro).

## 9.1 Recorte

### Contrato de la API (la subida actual crece, no cambia)

`POST /api/admin/branding/logo` y `POST /api/admin/loyalty/logo` (mismos permisos, misma ruta, mismo límite de uso):

| Campo multipart | Obligatorio | Contenido |
|---|---|---|
| `file` | sí | El archivo ORIGINAL, tal como lo eligió el usuario (el navegador no lo recodifica). |
| `crop` | no | JSON `{"x":n,"y":n,"width":n,"height":n}` en píxeles de la imagen YA girada por EXIF. |
| `sourceWidth`, `sourceHeight` | solo con `crop` | Tamaño de la imagen que vio el navegador (ya girada). |

- El servidor lee las partes con `request.parts()`, así el orden de los campos no importa.
- Una sola pasada de `sharp`: `.rotate()` (EXIF) → `.extract(crop)` → `.resize(1024)` → PNG. No hay archivo intermedio (un recorte de una foto de 40 MP no se guarda en memoria como PNG gigante). `normalizeLogo(input, { crop })` recibe el recorte y las validaciones (formato real, 10 MB, 40 MP, mínimo 660 px por el lado largo) se aplican al RESULTADO del recorte.
- Validación de `crop` (400 en español, mismo mensaje: "El recorte no es válido. Vuelve a elegir la zona del logo."): JSON mal formado, campos que faltan o sobran, no numéricos (`"10"`, `NaN`, `Infinity`, `null`), negativos, no enteros (el navegador redondea; el servidor no), `width`/`height` ≤ 0, y `x+width` o `y+height` fuera de la imagen girada.
- `sourceWidth/sourceHeight` deben coincidir con las medidas de la imagen girada que calcula el servidor. Si no coinciden (un navegador que no aplicó el EXIF, por ejemplo) se rechaza con 400 en vez de recortar en otro lugar. Mensaje: "No pudimos recortar esta foto. Prueba con otra o sube la imagen sin recortar."
- Respuesta: igual que hoy más `"cropped": true` cuando se aplicó el recorte.
- Sin `crop`: se comporta exactamente como hoy (la pantalla vieja sigue funcionando durante el despliegue).
- **Despliegue gradual al revés** (pantalla nueva con un pod viejo): el pod viejo ignoraría `crop` y guardaría la imagen completa sin avisar. Por eso la pantalla exige `cropped: true` en la respuesta cuando mandó un recorte; si no viene, no usa el archivo y dice "No se pudo recortar. Intenta de nuevo en un minuto." (el archivo queda sin referencia y la limpieza de 7 días lo borra).

### "Quitar márgenes"

- Endpoint nuevo `POST /api/admin/branding/logo/trim` y `POST /api/admin/loyalty/logo/trim` (mismos permisos y límite). Recibe una copia reducida de la imagen (la que ya usa el recortador, máx. 1600 px por lado, PNG para no perder transparencia) y responde SOLO el rectángulo `{x,y,width,height}` que deja `sharp().trim({ threshold })` (borde blanco o transparente). No guarda nada.
- El navegador escala el rectángulo al tamaño real y lo pone como recorte inicial; el usuario lo ajusta. El archivo original se sube una sola vez, al final.
- Casos: imagen toda blanca o toda transparente → "No encontramos el logo en esta imagen."; sin márgenes → "Tu imagen ya no tiene márgenes que quitar."; JPEG con borde casi blanco (ruido de compresión) → umbral de tolerancia, con prueba; logo con fondo de color liso → el color de la esquina cuenta como margen (se documenta, se prueba).
- Costo: una llamada por clic, dentro del mismo límite de 60 subidas por 10 minutos.

### Pantalla

Flujo: elegir archivo → se abre el recortador (ventana propia) → "Usar este recorte" sube original + recorte → mismo flujo de hoy (`onChange(url)`, "falta guardar").

- Siempre se abre el recortador al elegir un archivo. Si el usuario no mueve nada, el recorte es la imagen completa y NO se manda `crop` (cero cambio de comportamiento).
- Controles: arrastrar para mover, rueda o pellizco con dos dedos para acercar, botones **+** y **−** y un deslizador (todos ≥ 40 px), "Quitar márgenes", "Cancelar", "Usar este recorte". Teclas de flecha mueven el recorte.
- Dos vistas previas en vivo debajo del recortador: franja de Apple (caja de 160×50 con el color de la tarjeta) y círculo de Google (margen de 15 %, color de la tarjeta). Se actualizan al soltar y mientras se mueve (limitado a ~10 por segundo).
- Aviso antes de subir si la zona elegida es chica: "Esta zona es muy chica y el logo se vería borroso. Acércate menos o usa una imagen más grande." y "Usar este recorte" queda desactivado (el servidor igual responde 400).
- Imagen enorme en Safari de iPhone: el recortador nunca dibuja el original. Se crea una copia reducida (≤ 2048 px por lado, con el EXIF ya aplicado por el navegador) y las coordenadas del recorte se escalan al tamaño real con `naturalWidth/Height` del original. Si el celular no puede abrir la imagen: "Tu celular no pudo abrir esta imagen. Prueba con otra más chica."
- Cancelar: se cierra, no se sube nada, `value` del logo no cambia, el archivo elegido se descarta.
- "Volver a recortar": ver decisión (b).

### Casos especiales (cada uno con prueba)

| # | Caso | Qué pasa | Prueba |
|---|---|---|---|
| 1 | Foto con EXIF 5-8 | El recorte cae donde el usuario lo vio (coordenadas en la imagen girada) | Unitaria: JPEG con cuadros de color en las esquinas y orientación 6 y 8 (y 5, 7), se recorta cada esquina y se comprueba el color. Navegador: foto girada en Chrome |
| 2 | Recorte con lado largo < 660 | Aviso en pantalla y botón desactivado; servidor 400 | Navegador + unitaria + e2e |
| 3 | Imagen enorme (40 MP) | Copia reducida para mostrar, coordenadas escaladas; el servidor valida contra el tamaño real | Navegador con imagen de ~36 MP en Chrome (Safari de iPhone real: NO verificable) |
| 4 | Coordenadas inválidas (negativas, fuera, no numéricas, área 0, JSON roto, campos de más o de menos) | 400 en español, no se guarda nada | Unitaria + e2e |
| 5 | `sourceWidth/Height` distintos a los del servidor | 400, no recorta | Unitaria + e2e |
| 6 | Sin recorte | Igual que hoy | e2e existente + uno nuevo |
| 7 | Volver a recortar un logo guardado | Según decisión (b) | Navegador + e2e |
| 8 | Cancelar | No se sube nada; el logo anterior sigue | Navegador (se cuentan las llamadas a la API) |
| 9 | Pantalla nueva con pod viejo | Falta `cropped: true` → no se usa el archivo | Unitaria del cliente |
| 10 | WebP animado | Se recorta el primer cuadro | Unitaria |
| 11 | Dos clics seguidos en "Usar este recorte" | Botón desactivado mientras sube; una sola subida | Navegador |
| 12 | Recorte sobre imagen con transparencia | Se conserva el alfa y el resto del flujo (icono, Google) no cambia | Unitaria |
| 13 | Celular: pellizco no desplaza la página | `touch-action: none` en el recortador, ventana con scroll bloqueado | Navegador con emulación táctil de Chrome (dos dedos con eventos táctiles); pellizco real en teléfono: NO verificable |
| 14 | Quitar márgenes: imagen toda blanca / sin márgenes / transparente / JPEG ruidoso | Mensajes de arriba | Unitaria + e2e |

## 9.2 Textos

### Aviso al guardar el logo de la tienda

- Se pregunta SOLO si hay programas que usan el logo de la tienda (sin logo propio). El servidor lo dice: `GET /api/admin/branding/logo/impact` (`settings.manage`) → `{ programs: n }`, donde `n` = programas de la tienda sin logo propio, y 0 si el módulo de lealtad está apagado. La pantalla lo consulta al pulsar "Guardar cambios" (no antes, para que no esté viejo). Si la consulta falla, se pregunta igual (lado seguro).
- Si `n = 0`: guarda sin preguntar.
- Al cambiar: título "Cambiar el logo de la tienda". Mensaje: "Tus clientes verán el nuevo logo en la tarjeta de lealtad de su celular. No reciben ningún aviso y no tienen que hacer nada." Botones **Guardar** / **Cancelar**.
- Al quitar: título "Quitar el logo de la tienda". Mensaje: "La tarjeta de lealtad de tus clientes mostrará el dibujo de sellos en lugar del logo. No reciben ningún aviso." Botones **Quitar logo** / **Cancelar**.
- El botón "Quitar logo" del logo de la tienda ya no abre su propia pregunta (la tienda se aplica al guardar y el aviso sale ahí; hoy se preguntaría dos veces).

### Revisión del resto de textos (antes → después)

| Dónde | Antes | Después |
|---|---|---|
| Ayuda del logo de la tienda | "Se muestra en tu tienda, en el ícono de la pestaña y en las tarjetas de lealtad (Apple y Google Wallet). PNG, JPG o WebP de al menos 660 px por el lado largo; con fondo transparente se ve mejor." | "Aparece en tu tienda en línea, en la pestaña del navegador y en la tarjeta de lealtad que tus clientes guardan en su celular. Usa una imagen grande y nítida; si tiene fondo transparente, se ve mejor." |
| Ayuda del logo del programa (con logo de tienda) | "Si no subes uno, la tarjeta usa el logo de tu tienda." | Igual |
| Ayuda del logo del programa (sin logo de tienda) | "Si no subes uno, la tarjeta usa el logo de tu tienda o, si no hay, un sello. PNG, JPG o WebP de al menos 660 px por el lado largo." | "Si no subes uno, la tarjeta mostrará el dibujo de sellos." |
| Marca de pendiente | "El cambio de logo se aplica al guardar." | "Falta guardar para aplicar el cambio." |
| Subida correcta | "Logo subido." / "Logo subido. Se verá bien, pero con una imagen más grande se vería más nítido." | "Logo listo." / "Logo listo. Con una imagen más grande se vería más nítido." |
| Quitar logo del programa (diálogo) | "Al guardar el programa, la tarjeta usará el logo de la tienda (o el dibujo de sellos si la tienda no tiene). Las tarjetas instaladas se actualizarán." | Con logo en la tienda: "La tarjeta de tus clientes usará el logo de tu tienda cuando guardes el programa. No reciben ningún aviso." Sin logo en la tienda: "La tarjeta de tus clientes mostrará el dibujo de sellos cuando guardes el programa. No reciben ningún aviso." Botones **Quitar logo** / **Cancelar** |
| Formato no permitido | "Formato no permitido. Sube un archivo PNG, JPG o WebP (no SVG ni GIF)." | "Ese archivo no es una imagen que podamos usar. Prueba con una foto o con tu logo guardado como imagen (JPG, PNG o WebP)." |
| Imagen muy pequeña | "La imagen es muy pequeña (200×200). Debe medir al menos 660 px por el lado más largo para verse bien en las tarjetas." | "La imagen es muy chica y se vería borrosa en las tarjetas. Usa una más grande." |
| Pesa demasiado | "La imagen pesa más de 10 MB. Elige una más ligera." | "La imagen pesa demasiado. Elige una más ligera (menos de 10 MB)." |
| Demasiados píxeles | "La imagen tiene demasiados píxeles. Usa una de máximo 40 megapíxeles." | "La imagen es demasiado grande. Prueba con una más chica." |
| Vacía | "La imagen llegó vacía (0 bytes). Si viene de iCloud, descárgala primero e intenta de nuevo." | "La imagen llegó vacía. Si está en iCloud, descárgala primero en tu celular e intenta de nuevo." |
| No se pudo leer / procesar | "No se pudo leer la imagen. Sube un archivo PNG, JPG o WebP." / "No se pudo procesar la imagen. Prueba con otro archivo PNG, JPG o WebP." | "No pudimos abrir esa imagen. Prueba con otra." |
| Configuración, logo que no es de la tienda | "El logo debe subirse desde el panel (Configuración → Logo de la tienda)." | "Sube el logo desde Configuración → Logo de la tienda." |
| Recorte | (nuevo) | Título "Ajusta tu logo". Ayuda: "Mueve la imagen con el dedo o el mouse y acércala con los botones + y −." Botones "Quitar márgenes", "Cancelar", "Usar este recorte". Vistas previas: "Así se verá en Apple" y "Así se verá en Android". |
| Etiquetas internas | "heredar", "maestro", "re-emitir" | No aparecen en pantalla (solo en código y registros) |

## 9.3 Qué se reutiliza y qué no

| Pieza | Uso |
|---|---|
| `LogoUploader.tsx` | Sigue siendo el control del panel; ahora abre el recortador antes de subir. Misma ruta de subida, mismos permisos, mismo límite de uso. |
| `ConfirmDialog` / `useConfirmDialog` | Todos los avisos y preguntas (guardar, quitar). |
| `PassPreview.tsx` | Se extraen sus dos dibujos del logo (franja de Apple y círculo de Google) como componentes exportados y los usan tanto la vista previa de la tarjeta como el recortador, para que las reglas visuales sean una sola. No se mete la tarjeta completa en el recortador: necesita nombre, sellos y programa, que el recortador no tiene. Cambio pequeño en `PassPreview.tsx`. |
| `normalizeLogo`, `saveLogo`, ruta de subida, `pruneUnusedLogos` | Reutilizados; `normalizeLogo` recibe `{ crop }` opcional. |
| NO reutilizado: `ConfirmDialog` como contenedor del recortador | Es una ventana angosta (max-w-xs) para preguntas; el recortador necesita pantalla casi completa en celular. No hay un modal genérico en `components/`; se crea `LogoCropper.tsx` con el mismo estilo de fondo y esquinas. |
| NO reutilizado: `ImageUpload.tsx` | Sigue atado a productos y usa `alert()`. |

## 9.4 "No reciben ningún aviso": cómo está verificado y qué falta

- Por código (ya revisado): la re-emisión (`refreshProgramCards` → `sendCardUpdate(id)`) no manda oferta ni texto de aviso; el campo "Último aviso" conserva su valor, y Apple solo muestra notificación cuando cambia un campo con `changeMessage` (los contadores no tienen; el logo es una imagen). En Google no se agrega mensaje al objeto (`notify` es falso sin oferta) y la clase no define `notifyPreference` (la documentación de Google dice que sin él no se notifica).
- Prueba que se agregará: unitaria que arma el `pass.json` de Apple con dos logos distintos y comprueba que todos los campos (valores y `changeMessage`) son idénticos, y que el payload de la clase de Google con logo nuevo no trae `messages` ni `notifyPreference`.
- NO verificable sin teléfono real: que iOS y Android de verdad no muestren nada en la pantalla de bloqueo al llegar el logo nuevo. Hay que probarlo con un iPhone y un Android reales en staging antes de dejar el texto "No reciben ningún aviso" a producción.

## 9.5 Decisiones que necesito

**a) Forma del recorte**
- A (tu propuesta): libre (cualquier proporción, con asas en las esquinas), con las dos vistas previas.
- B: proporción fija con tres botones: "Cuadrado" (1:1), "Ancho" (3,2:1, la franja de Apple) y "Como la imagen". La imagen se mueve y se acerca bajo un marco fijo.
- Recomendación: A si el dueño puede subir logos de cualquier forma (horizontales, verticales); B es más simple para quien no sabe de recortes. Con "Quitar márgenes" la proporción sale sola del logo, así que A no complica el caso común.

**b) Volver a recortar un logo ya guardado**
- A: recortar el archivo guardado (1024 px). No pide nada al usuario y funciona en celular. Límite: no se puede dejar menos de 660 px, así que un logo guardado de 700×700 casi no admite recorte, y no se recupera resolución.
- B: pedir el archivo otra vez. Mejor calidad y sin límite extra, pero el dueño tiene que encontrar el archivo.
- C: guardar también el original. NO lo recomiendo: el almacenamiento público (`/api/public/storage/*`) no tiene control de acceso y el original puede traer ubicación GPS en sus metadatos.
- Recomendación: A como acción principal ("Ajustar logo guardado") y B como "Subir otra imagen".

**c) Librería o componente propio** (datos de npm al 2026-12-07; no los he probado en este proyecto)

| | react-easy-crop 6.2.5 | cropperjs 2.3.1 | react-image-crop 11.1.2 | Propio |
|---|---|---|---|---|
| Licencia | MIT | MIT | ISC | n/a |
| Tamaño sin comprimir | 281 KB (1 dependencia) | 557 KB (2 paquetes del mismo autor) | 115 KB (sin dependencias) | ~0 |
| Descargas por semana | 5,8 M | no consulté | 4,6 M | n/a |
| Última versión | 2026-11-09 | 2026-10-16 | 2026-06-21 | n/a |
| Arrastre y zoom con rueda | sí | según su documentación (no pude leer el README: el enlace no cargó) | arrastre sí; zoom no incluido | por escribir |
| Zoom con dos dedos | sí (gestos táctiles propios) | por verificar | no incluido | por escribir |
| Recorte libre con asas | **no**: solo proporción fija (`aspect`) | sí | sí | por escribir |
| Integración con React 18 / Next 14 | nativa | componentes web: requiere cargarlo solo en el navegador y tipos propios | nativa | nativa |
| Resultado | `croppedAreaPixels` en píxeles de la imagen original | por verificar | píxeles de la imagen mostrada (hay que escalar) | el que definamos |

- Si eliges (a) = B → **react-easy-crop**: es lo que mejor cubre arrastre + zoom + dos dedos + píxeles reales, mantenimiento reciente y MIT.
- Si eliges (a) = A → ninguna librería probada cubre libre + dos dedos a la vez sin riesgo: **cropperjs 2** parece cubrirlo pero no lo he comprobado (por eso la tabla dice "por verificar"); lo valido con una prueba de humo antes de comprometerme y, si no pasa, hago un componente propio (~250 líneas, la parte táctil es la de más riesgo).
- Recomendación general: (a) = B con react-easy-crop si quieres el camino más corto y seguro; (a) = A con cropperjs 2 si el recorte libre importa más que el riesgo.

**d) (menor)** Quitar el aviso propio del botón "Quitar logo" de la tienda (se pregunta una sola vez al guardar). Recomendación: sí, como está descrito arriba.

## 9.6 Decisiones del dueño y cómo quedó

| # | Decisión | Resultado |
|---|---|---|
| a | Proporción fija | Botones "Como la imagen", "Cuadrado", "Ancho" (3,2:1) y, tras "Quitar márgenes", "Ajustado al logo". |
| b | No se vuelve a recortar un logo guardado | Solo hay recortador al elegir un archivo; se quitó ese caso. |
| c | Librería | `react-easy-crop` 6.2.5 (MIT), versión fija. |
| d | Una sola pregunta al guardar | "Quitar logo" de la tienda solo marca el cambio; el aviso sale al guardar y solo si `GET /api/admin/branding/logo/impact` dice que algún programa usa el logo de la tienda. En el programa se conserva la pregunta al quitar, con texto nuevo. |

Diferencias con la propuesta: la copia reducida del recortador es de 1600 px (no 2048) y se usa también para "Quitar márgenes"; el marco siempre es de proporción fija, así que "Ajustado al logo" toma la proporción del logo encontrado.
Los dibujos del logo de Apple y Google se extrajeron de `PassPreview.tsx` (`ApplePassLogo`, `GooglePassLogo`) y los usan la tarjeta y el recortador.

## 10. Cambios después de la integración (2026-12-07)

- Sin aviso al guardar o quitar el logo. Decisión del dueño: "si le da guardar, que se guarde y listo"; el mensaje
  ("tus clientes no reciben ningún aviso") metía ruido. Se quitaron la pregunta de Configuración, la de "Quitar logo" del
  programa, la opción `removeMessage` de `LogoUploader` y el endpoint `GET /api/admin/branding/logo/impact` (solo existía
  para esa pregunta). Verificado en un iPhone real en staging: dos cambios de logo no mandaron ninguna notificación.
- Vista previa de Android con logos opacos: el círculo usa el mismo color que Google recibe. Una sola regla,
  `logoBackdropHex` (`@storehub/schemas/logo-backdrop`), en el servidor (`logo-images.ts`, píxeles de sharp) y en la vista
  previa (`GooglePassLogo`, píxeles de un canvas).
