# Landing pública de StoreHub con demo en vivo de lealtad

Estado: **construido en la rama `feat/landing` (sin commit), pendiente de revisión e integración. Decisiones del dueño en la sección 14; lo que cambió respecto a la propuesta, en la sección 15.**
Fecha: 2026-12-05. Rama `feat/landing` (desde `main` c52412c).

## 1. Objetivo

La raíz `storehub.barreramelchorf.top` hoy muestra solo el título "StoreHub" y un enlace a "Platform Admin". Se
reemplaza por una página que vende el sistema de lealtad a dueños de negocio y deja que el visitante lo pruebe
en su propio celular en menos de un minuto: crea una tarjeta de prueba, recibe un sello como notificación y canjea
un premio.

Decisiones del dueño ya tomadas: dominio raíz, sin precios, contacto por botón de WhatsApp (número en
configuración; sin número no hay botón), la tarjeta demo dura 24 horas.

## 2. Qué hay hoy (leído en el código)

| Pieza | Dónde | Relevancia |
|---|---|---|
| Raíz | `apps/web/src/app/page.tsx`: rama `isPlatform` (`host.includes('storehub') \|\| localhost`) y rama de dominio propio | Solo se reemplaza la rama de plataforma y su `generateMetadata`. |
| Alta pública | `POST /api/public/loyalty/enroll` (`routes/loyalty-public.ts`) | Pide correo y teléfono, detecta duplicados y manda correo de recuperación. No sirve tal cual para la demo (solo nombre). |
| Sello y canje | `addStamp`, `redeemPrize` en `lib/loyalty/movements.ts` | Son la única lógica de sellos. **`addStamp` no revisa el límite diario**: lo revisa quien lo llama con `dailyLimitReached`. Para la demo basta con no llamarla, sin tocar `movements.ts`. |
| Avisos al celular | `pushDispatcher.updateCard(cardId, …, { earned / prizeEarned / redeemed })` | Apple: push + el aviso sale de la tabla de movimientos. Google: PATCH + mensaje. |
| Estado de instalación | `apple_pass_registrations` (iPhone) y `google_link_opened_at` / `google_has_users` (Android), `lib/loyalty/install-state.ts` | La página lo usa para decir "todavía no agregas la tarjeta". |
| Anular tarjeta | `POST /cards/:id/void` → `status='voided'`, Apple `voided:true`, Google `EXPIRED` | Es exactamente la caducidad que pide la demo. |
| Resolución de tienda | `middleware/tenant.ts` (subdominio, dominio propio, `x-tenant-slug`, `DEFAULT_TENANT_SLUG`) | En la raíz de plataforma no resuelve ninguna tienda: las rutas demo resuelven la tienda demo por su cuenta. |
| Trabajos | `worker.ts` + pg-boss (`lib/jobs/definitions.ts`) | Ahí vive la limpieza. |
| Límite por IP | `ENROLL_IP_LIMIT` = 60/hora (`lib/rate-limits.ts`) | Referencia para los límites demo. |
| Web | `WalletButtons`, `wallet-platform.ts`, `qrcode` 1.5.4 ya instalados | Se reutilizan para botones de Apple/Google y QR. |

## 3. Estructura de la página

Una sola página (`/`), renderizada en servidor, con JavaScript solo en la demo (isla cliente). Sin librerías
nuevas de UI.

1. **Cabecera**: logo "StoreHub" y botón "Pruébala en tu celular" (ancla a la demo). Sin enlace "Platform Admin".
2. **Héroe**: titular de beneficio, una línea de apoyo y un solo botón principal "Pruébala en tu celular".
   - Titular: **"Que tus clientes vuelvan a tu negocio, con una tarjeta en su celular"**.
   - Apoyo: "Tarjeta de sellos en Apple Wallet y Google Wallet. Sin app que instalar. Tú les avisas cuando
     toca regresar."
   - Imagen: captura real de la tarjeta en el celular (WebP, con tamaño fijo, sin video).
3. **Demo en vivo** (sección 5).
4. **Cómo funciona** en 3 pasos: el cliente agrega su tarjeta, tú le das el sello al cobrar, él recibe el aviso.
5. **Funciones** con capturas reales (sección 4).
6. **Próximamente**, marcado así (sección 4.2).
7. **Contacto**: botón "Escríbenos por WhatsApp" (solo si hay número configurado) y una línea de privacidad.
8. **Pie**: aviso de privacidad breve (sección 8). No enlaza a `/platform/login`; el panel sigue en esa ruta.

### 3.1 Textos (español de México, sin términos técnicos)

- Beneficio de cada función en una frase, escrita para un dueño de cafetería o tienda. Ejemplos:
  - Tarjeta en el celular: "Tus clientes llevan su tarjeta en Apple Wallet o Google Wallet. No pierden la
    tarjeta de cartón y tú no imprimes nada."
  - Escáner de Lealtad: "Abres el escáner en tu celular o tu computadora y se suma la visita. Si ya completó sus
    sellos, eliges si le das su premio o le sumas la visita."
  - Campañas: "Manda una oferta a todas las tarjetas. Usa {nombre} para que cada cliente vea su nombre."
  - Cumpleaños y última visita: "Felicita a tus clientes en su cumpleaños y recuérdales volver cuando llevan
    días sin venir."
  - Solo tarjetas instaladas: "El envío llega a las tarjetas que sí están en un celular, para que sepas a cuántas
    personas llegas."
- Los textos finales se afinan al construir y se listan en el reporte. Nada de "SaaS", "multi-tenant", "pase".

## 4. Contenido real

### 4.1 Capturas reales

- Salen de un stack local (`docker compose`) con la tienda demo y datos inventados (`@loyalty-test.invalid`,
  nombres ficticios). **Nunca de prod ni con datos de clientes.**
- Un script (`scripts/landing-screenshots.mjs`, navegador sin cabeza) las genera, para que se puedan repetir si
  cambia la interfaz. Cada captura se recorta al contenido, se convierte a WebP (y AVIF si ayuda) con `sharp`, en
  2 tamaños, y se guarda en `apps/web/public/landing/` con ancho y alto fijos (sin saltos de diseño).
- Capturas: tarjeta en Apple Wallet y en Google Wallet; escáner de Lealtad en un celular (tarjeta con premio:
  canjear o sumar visita); editor de campaña con variables; avisos de cumpleaños y última visita; vista de tarjetas
  con el indicador "instalada".
- **Regla (2026-12-07): StoreHub son dos productos que se venden por separado, POS y Lealtad.** La integración
  (tarjeta en la venta, premio como producto en $0, sello al cobrar, aprobaciones de ventas) solo existe si la tienda
  contrata los dos. La landing promueve Lealtad sola: nada de lo que muestra puede depender del POS.
- **Límite honesto**: Apple Wallet y Google Wallet reales no corren en Compose. La captura de la tarjeta
  en la billetera se hace con el pase real renderizado (la vista previa de la tarjeta que ya muestra el panel o
  el `.pkpass` abierto en un simulador de iPhone). Se dice en el reporte exactamente qué es cada imagen.

### 4.2 "Próximamente"

Solo lo que **no** está en prod, con etiqueta visible "Próximamente":

- Tipos de tarjeta (rama `feat/loyalty-card-types`, no está en prod).
- Logo con recorte (rama `feat/store-logo`, no está en prod).

Regla: antes de entregar se verifica qué está en prod (`storehub:version` y las ramas). Si alguna ya se promovió,
pasa a "Funciones". Sin fechas ni promesas. Las capturas de "Próximamente" no se muestran si la función aún no
tiene una interfaz estable; en ese caso va solo el texto.

### 4.3 Rendimiento y SEO

- Meta: `title`, `description`, Open Graph (título, descripción, imagen 1200×630), `lang="es-MX"`, `canonical`.
  Se define en `generateMetadata` de la rama de plataforma.
- Imágenes: `next/image` con WebP, tamaños explícitos, carga diferida debajo del pliegue y prioridad solo para la
  imagen del héroe. Sin video. Tipografía del sistema (sin fuentes externas).
- JavaScript: el servidor renderiza todo menos la demo. La isla de la demo carga con `dynamic()` al acercarse al
  pliegue; el generador de QR solo se carga en computadora.
- Meta: Lighthouse móvil (Performance, Accesibilidad, Buenas prácticas, SEO) ≥ 90 en la imagen de producción. Se
  reportan los números reales aunque queden abajo.

## 5. La demo en vivo

### 5.1 Flujo

1. El visitante ve el campo "Tu nombre" y el botón "Crear mi tarjeta de prueba". Aviso corto de privacidad debajo.
2. Se crea la tarjeta; aparecen los botones de Apple Wallet / Google Wallet (los mismos de hoy, según el celular).
   En computadora aparece un QR que abre la demo en el celular (la página `/?demo=1#demo`; el nombre se escribe
   en el celular, no se manda por el QR).
3. Con la tarjeta creada, la página muestra su estado y hace consulta cada pocos segundos (sección 5.4):
   "Esperando que agregues la tarjeta…" → "Tarjeta agregada".
4. Botón **"Simular una visita"**: suma un sello y manda el aviso al celular. Muestra "Sellos: 2 de 5".
5. Al llegar a la meta, el botón cambia a **"Canjear premio"**. Al tocarlo llega el aviso de canje y los sellos
   vuelven a 0 (la tarjeta se puede seguir probando hasta que caduque).
6. Muestra "Tu tarjeta de prueba caduca en 23 h 41 min".

### 5.2 La tienda demo

- Tienda propia: nombre **"Café Demo StoreHub"**, slug configurable (`DEMO_TENANT_SLUG`, por defecto
  `demo-storehub`), módulo de lealtad activo, un programa: meta de 5 sellos, premio "Café de cortesía", sin
  sellos de bienvenida, avisos de visita/premio/canje activos. Nunca se usa Xalli ni datos reales.
- Se crea con un script idempotente `apps/api/src/scripts/seed-demo-store.ts` (se puede correr varias veces) que
  usa la misma lógica que la API de plataforma. Se corre igual en Compose, staging y prod; lo corre Kiro (los
  agentes no escriben en servidores). Se agrega al `docker-compose` y al e2e para que exista en pruebas.
- Usuarios y productos del POS demo: solo en el stack local para las capturas (script de datos de captura
  aparte). En staging/prod la tienda demo tiene únicamente el programa, sin usuarios con contraseña.
- Una tienda se considera "demo" solo si su slug coincide con `DEMO_TENANT_SLUG` **y** su configuración trae
  `demo: true`. Si falta cualquiera de las dos, los endpoints demo responden 404.

### 5.3 Endpoints nuevos (todos bajo `/api/public/demo/`, fuera de `resolveTenant`)

El plugin resuelve la tienda demo por su cuenta. **Ningún endpoint recibe tienda, programa ni identificador de
tienda del cliente**, así no puede sumar sellos en otra tienda.

| Endpoint | Qué hace |
|---|---|
| `GET /api/public/demo/config` | Dice si la demo está disponible, meta de sellos, premio, duración y número de WhatsApp (si hay). La página lo usa para decidir qué mostrar. |
| `POST /api/public/demo/cards` | Crea la tarjeta demo con `{ name }`. Devuelve `cardId`, `demoToken`, `expiresAt`, `appleUrl`, `googleUrl`. Límite por IP. |
| `GET /api/public/demo/cards/:id` | Estado: sellos, meta, `installed` (iPhone/Android), `expiresAt`, si ya puede canjear, cuántos avisos con sonido quedan hoy en Android. Requiere el token. |
| `POST /api/public/demo/cards/:id/visit` | "Simular una visita". Requiere token. |
| `POST /api/public/demo/cards/:id/redeem` | "Canjear premio". Requiere token. |

El token va en el encabezado `x-demo-token`.

### 5.4 Cómo se reutiliza la lógica

- **Crear tarjeta**: se extrae del `enroll` actual el ciclo de inserción con código de miembro y reintento
  (≈15 líneas) a `lib/loyalty/create-card.ts`. Lo usan `enroll` (mismo comportamiento) y la demo. Sin duplicar.
  *Riesgo*: toca `loyalty-public.ts`, que también puede tocar la sesión de tipos de tarjeta (ver sección 9).
  Alternativa si se prefiere no tocarlo: copiar esas 15 líneas (más mantenimiento).
- **Pase de Apple y de Google**: se usan tal cual los enlaces `/api/public/loyalty/card/:id/apple.pkpass` y
  `/google`. Funcionan por id de tarjeta y no dependen de la tienda del host.
- **Sello y canje**: `addStamp` y `redeemPrize` dentro de una transacción con la fila de la tarjeta bloqueada
  (`FOR UPDATE`), igual que el escáner. Se pasa un `userId` de sistema (ver 5.6). Después se llama a
  `pushDispatcher.updateCard` igual que en el escáner.
- **Estado de instalación**: `installView` y el conteo de `apple_pass_registrations`.
- **Qué NO se reutiliza y por qué**: el `enroll` completo (pide correo/teléfono, manda correos de
  recuperación y bloquea duplicados: nada de eso aplica) y las rutas de administración del escáner (exigen
  usuario y tienda del token, no son públicas).

### 5.5 Seguridad de los endpoints demo

- **Prueba de que la tarjeta es de ese navegador**: al crearla se genera un token aleatorio de 32 bytes. Solo se
  guarda su hash SHA-256 en la tarjeta. El navegador lo guarda en `localStorage` junto con el `cardId`. Sin token
  correcto: 404 (no 403, para no confirmar que existe).
- **Solo tarjetas demo**: cada operación exige `loyalty_cards.demo_expires_at IS NOT NULL` y
  `tenant_id = tienda demo` y `status = 'active'` y no caducada. Una tarjeta real nunca cumple esto.
- **Límites** (valores propuestos, se ajustan con las mediciones):
  - Crear tarjeta: 5 por IP por hora y 40 por IP por día (más estricto que `ENROLL_IP_LIMIT`, que es 60/hora).
    Tope global de tarjetas demo vivas (por ejemplo 2 000): al llegar, "La demo está muy concurrida, intenta en
    unos minutos".
  - Visita: 1 cada 3 s por tarjeta, 12 sellos por tarjeta en total en su vida de 24 h, 60 por IP por hora.
  - Canje: solo con meta alcanzada (lo decide `redeemPrize`), 1 cada 3 s, máximo 3 canjes por tarjeta.
  - Todo con `@fastify/rate-limit` por IP y contadores por tarjeta en la base (conteo de movimientos), sin Redis
    nuevo.
- **Un sello por día desactivado solo en la demo**: el endpoint de visita no llama a `dailyLimitReached`. El
  programa demo conserva `maxScansPerDay` normal, así el escáner real jamás ve la excepción. El tope de 12 sellos
  y los 3 s entre visitas reemplazan esa regla.
- **Captcha**: propuesta, **no** poner captcha desde el inicio. Los límites por IP, el tope global y el tope de
  vida de 24 h acotan el daño (peor caso: llenar la tienda demo, que está aislada de las reales). Si en una
  campaña se ve abuso, se agrega Cloudflare Turnstile (gratis, sin molestar al usuario) solo al crear tarjeta. Es
  una decisión del dueño (sección 10).
- Entrada validada con Zod: `name` de 1 a 40 caracteres, sin saltos de línea ni caracteres de control; el nombre
  se muestra siempre como texto (React lo escapa) y en el pase se usa como ya hace `enroll`.

### 5.6 Actor de los movimientos

`addStamp` y `redeemPrize` piden `userId` (hoy es un usuario real que escanea). Para la demo se necesita un
valor que identifique la acción sin ser una persona. Opciones: (a) un usuario de sistema "demo" dentro de la
tienda demo, creado por el script con contraseña aleatoria que se descarta; (b) permitir `performedBy` nulo. La
(b) hace que el movimiento no cuente como "hecho por una persona" en la regla diaria y en reportes, y cambia el
tipo de una columna usada por tiendas reales. **Recomiendo (a)**: no toca el esquema de las tiendas reales.
El usuario no tiene permisos útiles (rol sin permisos) y nadie conoce su contraseña.

## 6. Modelo de datos (migración 0040)

La migración de la landing es la 0040 (`idx 40`, `when 1796470000000`); la sesión de tipos pasa a 0041-0043. No depende de las de tipos.

```sql
ALTER TABLE loyalty_cards ADD COLUMN IF NOT EXISTS demo_expires_at timestamp;
ALTER TABLE loyalty_cards ADD COLUMN IF NOT EXISTS demo_token_hash text;
CREATE INDEX IF NOT EXISTS loyalty_cards_demo_expires_idx ON loyalty_cards (demo_expires_at) WHERE demo_expires_at IS NOT NULL;
```

- Columnas nulas y sin valor por defecto: las tarjetas reales quedan en `NULL` y nada cambia para ellas. Sin
  restricciones de unicidad ni `NOT NULL`, así que no hay consulta de verificación de datos que pedir en prod.
- Alternativa descartada: tabla aparte `demo_cards`. Obligaría a duplicar el vínculo con la tarjeta y los
  endpoints de pase buscan en `loyalty_cards`.

## 7. Caducidad a las 24 horas

1. `demo_expires_at = now() + 24 h` al crear. Los endpoints rechazan (410 "Tu tarjeta de prueba ya caducó") si
   venció, aunque el trabajo aún no corra.
2. **Trabajo del worker** `loyalty-demo-expire`, cada 10 minutos (`LOYALTY_DEMO_EXPIRE_CRON`):
   - Tarjetas demo vencidas y activas: `status='voided'` y `sendCardUpdate` (Apple `voided:true` por push y Google
     `EXPIRED`, el mismo camino que "anular"). Por lotes, con `shouldStop`.
   - Tarjetas demo vencidas hace más de 1 hora y ya anuladas: se borran (cascada a movimientos y registros de
     Apple) y también las filas de `loyalty_notice_log` si no las borra la cascada. Verifico las claves foráneas
     al programar. El margen de 1 hora deja que el celular reciba el "anulado" antes de borrar la fila (el web
     service de Apple necesita la tarjeta para responder). Si el celular no se conectó en ese tiempo, la tarjeta
     queda en el celular y Apple responderá 404 al consultarla; se prueba qué muestra iOS.
3. **Nunca recibe campañas**: las campañas y avisos programados solo envían a tarjetas `active` del programa; la
   tarjeta demo está en un programa que **no tiene campañas** y se excluye de todas las consultas de envío con
   `demo_expires_at IS NULL`, para que ni un administrador de la tienda demo pueda mandar algo por error. Pruebo
   cada camino de envío (campaña, cumpleaños, última visita, reemisión de programa).
4. Los avisos de "última visita" y "cumpleaños" no aplican: sin cumpleaños y con 24 h de vida.
5. Visitante que vuelve: la página lee `cardId` y token de `localStorage`, llama `GET /demo/cards/:id` y, si la
   tarjeta sigue vigente, muestra el estado actual y los botones; si caducó (410/404), borra lo guardado y
   muestra el formulario con "Tu tarjeta de prueba caducó. Crea otra".
6. Pasadas las 24 h el visitante puede crear otra (la IP tiene su propio límite).

## 8. Datos personales

- Solo se guarda el **nombre**. Sin teléfono, correo ni cumpleaños (columnas `NULL`).
- Aviso bajo el formulario (texto exacto, corregido en la revisión): "Guardamos solo tu nombre para mostrarlo en la tarjeta de
  prueba. A las 24 horas lo borramos de nuestros sistemas y en tu celular la tarjeta queda como vencida hasta que la quites.
  No lo compartimos."
- **No se registran nombres en logs**: los logs de las rutas demo registran solo `cardId` abreviado y resultado.
  Se verifica que el logger de Fastify no imprima el cuerpo, y una prueba lo comprueba.
- El nombre aparece en el pase (como en cualquier tarjeta). Se borra con la tarjeta.
- Los nombres de la tienda demo no entran en estadísticas ni exportaciones de otras tiendas (aislada por
  `tenant_id`).

## 9. Casos especiales analizados

| Caso | Qué pasa |
|---|---|
| **Google solo da 3 avisos con sonido por tarjeta al día** | La cuarta visita en Android actualiza la tarjeta pero no suena. La página lo dice sin tecnicismos: "En Android, la billetera avisa hasta 3 veces al día por tarjeta. Si no te suena la cuarta, tu sello sí quedó en la tarjeta." Se cuenta con los movimientos del día; el servidor no depende de que Google lo confirme. En iPhone no aplica. |
| **iPhone sin tarjeta instalada** | `installed.iphone=false`: la página muestra "Aún no agregas la tarjeta. Toca el botón de Apple Wallet" y **deshabilita** "Simular visita" (si no, el aviso nunca llega y parece que falla). |
| **El visitante borra la tarjeta del Wallet** | Apple avisa al servidor (se borra el registro) y el estado cambia a "No encontramos tu tarjeta en el celular". La página lo detecta en la siguiente consulta y vuelve a ofrecer agregarla. |
| **Android: instalación incierta** | Las llamadas de Google son de mejor esfuerzo y nunca son la única razón para negar algo (regla del dueño del 2026-12-05). En Android la página **no bloquea** la visita: muestra el estado ("Google dice que está agregada" / "Aún no vemos tu tarjeta") como información y deja tocar el botón. |
| **Computadora** | QR a la demo; el formulario en computadora también funciona (útil para pruebas) y muestra además el QR del pase. |
| **Navegador sin `localStorage` o modo privado** | La tarjeta se crea pero no se puede recuperar al volver; la página lo avisa y deja copiar el enlace "volver a mi demo" con el token en el fragmento (`#t=`; no llega a los logs del servidor). |
| **Doble clic / reintento de red** | Cada visita y canje lleva un `requestId` (el canje ya tiene índice único); la visita usa el espaciado de 3 s por tarjeta. Un doble toque no da dos sellos. |
| **Canje sin meta** | `redeemPrize` devuelve `null`, responde 409 "Aún no completas tus sellos". |
| **Tarjeta caducada o anulada** | 410 con texto claro; la página ofrece crear otra. |
| **Otro visitante adivina un `cardId`** | Sin token: 404. Los `cardId` son UUID. |
| **Intento de usar una tarjeta de una tienda real** | `demo_expires_at IS NULL` ⇒ 404; además el id no coincide con la tienda demo. Prueba e2e. |
| **Tienda demo no existe o está mal configurada** | `/demo/config` dice `available:false` y la página oculta la demo y muestra solo las secciones informativas (la página nunca queda rota). |
| **API caída o lenta** | La landing se renderiza en servidor sin llamar a la API (solo `/demo/config` en el navegador); si falla, la demo muestra un mensaje en español y las secciones informativas siguen visibles. |
| **Muchos visitantes a la vez** | Medición en sección 11. El trabajo de caducidad corre en el worker, no en la API. Las rutas demo usan las mismas conexiones de la API; los límites por IP y el tope global evitan saturar. Las tiendas reales tienen sus propios caminos y no comparten contadores con la demo. |
| **Google: clase del programa demo** | Se crea una clase de Google para el programa demo al arrancar (ya existe `syncAllGoogleClasses`). Verifico que no afecte la cuota (cada tarjeta demo es un objeto más; revisaré el límite de objetos de Google con el plan). |
| **Apple: pase de la demo** | Mismos certificados que producción, el pase muestra "Café Demo StoreHub". Cada visita es un push APNs; los límites acotan el volumen. |
| **WhatsApp** | Número en `LANDING_WHATSAPP` (variable de entorno / config de Pulumi con valor por defecto vacío). Sin valor, el botón no aparece. El enlace es `https://wa.me/<número>?text=<mensaje en español>`. El número no está en el código ni en el repo. |

### Archivos compartidos con las otras sesiones

| Archivo | Quién más lo toca | Qué haré |
|---|---|---|
| `packages/db/src/schema.ts` | tipos, logo | Solo agrego 2 columnas a `loyaltyCards`. Puede dar conflicto de rebase menor. |
| `packages/db/migrations/meta/_journal.json` | tipos, logo | Solo agrego una entrada al final con el siguiente número libre. |
| `apps/api/src/routes/loyalty-public.ts` | posiblemente tipos | Solo extraigo el ciclo de alta a `create-card.ts` (si el dueño lo aprueba). |
| `apps/api/src/worker.ts`, `lib/jobs/definitions.ts` | ninguna conocida | Agrego un trabajo. |
| `lib/loyalty/campaigns.ts`, `scheduled-notices*`, `install-state-sql.ts` | tipos (avisos) | Agrego `demo_expires_at IS NULL` a las consultas de envío. Cambio de una línea por consulta. |
| `apps/web/src/app/page.tsx` | logo (rama de dominio propio muestra `logoUrl`) | Solo cambio la rama de plataforma y su metadata; no toco la de dominio propio ni `/t/<slug>`. |

El resto son archivos nuevos. No toco `movements.ts`, `pass-builder.ts`, `google-pass.ts`, `apple-pass.ts` ni el
módulo de logos.

## 10. Decisiones que necesito del dueño

1. **Captcha**: ¿arrancamos sin captcha (límites + tope global) y agregamos Turnstile solo si hay abuso? (recomendado)
2. **Extraer el alta de tarjeta** de `enroll` a `create-card.ts` (toca `loyalty-public.ts`, evita duplicar) o
   copiar ~15 líneas (no toca el archivo)? (recomiendo extraer)
3. **Actor de los movimientos**: usuario de sistema en la tienda demo (recomendado) o `performedBy` nulo.
4. **Metas de la demo**: ¿5 sellos y "Café de cortesía"? ¿Tope de 12 sellos y 3 canjes por tarjeta?
5. **Tarjetas demo vivas máximas** (propongo 2 000) y límites por IP (5 por hora, 40 por día).
6. **Número de WhatsApp** y mensaje inicial (por ejemplo "Hola, vi StoreHub y quiero información para mi
   negocio"). Se carga en config de Pulumi (`landing:whatsapp`); sin el número no aparece el botón.
7. **Apple**: ¿agrego `expirationDate` al pase demo (24 h) para que Apple Wallet lo marque como caducado por sí
   solo, aun si el celular no se conecta? (recomiendo; es un campo propio solo de las tarjetas demo y no cambia
   los pases reales.)
8. **Lo que se anuncia**: confirmo con ustedes qué sigue sin estar en prod antes de entregar (sección 4.2).
9. **Capturas**: ¿las de Apple/Google reales (celular físico) las toma el dueño o se usa la vista previa renderizada?
10. **Infra**: nuevas variables `DEMO_TENANT_SLUG`, `LANDING_WHATSAPP`, `LOYALTY_DEMO_EXPIRE_CRON` y los límites en
    `Pulumi.<stack>.yaml` con valor por defecto en código (sin ramas por nombre de stack). Propongo agregar solo
    las dos primeras al YAML; el resto con default en código.

## 11. Plan de pruebas

- **Unitarias** (`apps/api/src/__tests__`): token (hash y comparación en tiempo constante), reglas de límites y
  topes, cálculo de caducidad, "puede canjear", conteo de avisos con sonido de Android, validación del nombre,
  que los logs no incluyan el nombre. En web: la isla de la demo (estados: sin tarjeta, esperando instalación,
  lista, meta alcanzada, caducada, sin `localStorage`, API caída) y utilidades de QR.
- **e2e en Compose** (`pnpm e2e`, `apps/api/e2e/demo.e2e.test.ts`), con evidencia de comandos y salidas:
  - crear, visitar ×N, llegar a la meta, canjear; sellos y movimientos correctos;
  - **la tarjeta de una tienda real no se puede usar** en los endpoints demo (404) y la demo no suma sellos a
    una tarjeta real aunque se le pase su id y un token inventado;
  - sin token / token ajeno / token vencido;
  - límites por tarjeta y por IP, tope de 12 sellos, 3 canjes, tope global;
  - la regla de un sello por día sigue **activa** en el escáner real y **desactivada** solo en la demo;
  - caducidad: se adelanta `demo_expires_at` en la base de Compose, se corre el trabajo y se comprueba `voided`,
    pase Apple con `voided:true`, objeto Google `EXPIRED` (contra el simulador si existe, si no, contra la
    llamada que se hace), luego borrado;
  - ninguna campaña, aviso de cumpleaños ni de última visita ni reemisión llega a una tarjeta demo;
  - tiendas reales intactas: conteo de tarjetas y movimientos antes y después;
  - el log del API no contiene el nombre usado en la prueba.
- **Navegador con la imagen de producción** (`docker-compose.prod-image.yml`; escritorio y celular emulado):
  flujo completo de la demo, QR en escritorio, visitante que vuelve, tarjeta caducada, instalación detectada /
  no detectada, límites con mensajes, cuarta visita (texto de Android), sin errores de JavaScript en consola,
  sin `alert()`/`confirm()` nativos, la rama de dominio propio (tienda de Xalli) y `/t/<slug>` sin cambios, y que no existe el
  enlace "Platform Admin" (pero `/platform/login` sigue funcionando). Además las pruebas de sesión del AGENTS.md
  (admin y cajero) para comprobar que nada del panel cambió.
- **Rendimiento**: Lighthouse móvil sobre la imagen de producción (números reportados). Medición de carga con una
  herramienta simple contra Compose: tiempo de crear tarjeta (con pase Apple generado) y de una visita, con
  10/50/200 solicitudes concurrentes, p50/p95, y el efecto sobre el tiempo de respuesta del escáner de una
  tienda real durante la prueba. Se reporta lo medido y qué no es representativo (Compose en un portátil, sin
  Apple/Google reales).
- **No verificable aquí**: Apple Wallet y Google Wallet reales (notificaciones, límite de 3 avisos con sonido,
  qué muestra iOS con un pase anulado y borrado), APNs reales, WhatsApp real. Quedan como lista para Kiro y para
  probar en staging con un celular.

## 12. Supuestos sobre producción

- El add-on de lealtad y las claves de Apple y Google de prod funcionan para una tienda más.
- Crear una tienda demo en prod no cambia métricas ni facturación de otras tiendas.
- Ningún cliente real tiene un `loyalty_cards.demo_expires_at`, porque la columna es nueva.
- Las tarjetas de Google no tienen un tope de objetos que 2 000 tarjetas demo vivas puedan agotar.

## 13. Orden de entrega (después de aprobar)

1. Migración, `create-card.ts`, endpoints demo y trabajo de caducidad con pruebas.
2. Script de la tienda demo y datos de captura; e2e.
3. Página (héroe, demo, funciones) y capturas.
4. Navegador en imagen de producción, Lighthouse, medición de carga.
5. Reporte de entrega con la lista de verificado / no verificado.

## 14. Decisiones del dueño (2026-12-05)

1. Sin captcha al inicio. Turnstile solo si hay abuso.
2. Extraer el alta de tarjeta: pendiente de confirmar (se explicó qué significa). Por defecto: extraer.
3. Usuario de sistema en la tienda demo.
4. 5 sellos, "Café de cortesía", tope de 12 sellos y 3 canjes por tarjeta.
5. Límite de creación por IP: **20 por hora** (antes 5). El tope por día sube a 100 y el tope global queda en 2 000.
6. WhatsApp: el número se carga en config de cada ambiente (`landing:whatsapp`), no en el código. Enlace `wa.me/52<10 dígitos>`.
7. `expirationDate` de 24 h en el pase Apple demo: sí.
8. Capturas del pase en la billetera: pendiente.
9. Variables: `DEMO_TENANT_SLUG` y `LANDING_WHATSAPP`: pendiente de explicar.

## 15. Cómo quedó (2026-12-07) y cambios respecto a la propuesta

Cambios respecto a lo propuesto:

- **Límite diario por IP (100) reemplazado** por un tope global por minuto: 300 acciones de la demo (tarjetas creadas + visitas +
  canjes) en todo el sitio, contado en la base (vale con varias réplicas del API). Motivo: cada acción hace que el celular pida
  el pase otra vez (~150 ms de CPU del API según TECH_DEBT "Pases de Wallet"), y un pico de visitantes distintos no lo frena
  ningún límite por IP. Se puede ajustar con `DEMO_MAX_ACTIONS_PER_MINUTE` (por defecto 300). Quedan: 20 tarjetas por hora por IP,
  2 000 vivas, 600 creadas por hora en total.
- Los máximos por IP se pueden subir por variable de entorno (`DEMO_CREATE_IP_MAX`, `DEMO_ACTION_IP_MAX`, `DEMO_STATUS_IP_MAX`) solo
  en `docker-compose.yml`, para que las suites creen muchas tarjetas desde una IP. Producción usa los valores por defecto.
- **QR en escritorio con la misma tarjeta**: con la tarjeta creada, el QR lleva a `/#demo=<tarjeta>.<token>` y el celular
  continúa con esa tarjeta (el token viaja en el fragmento, no llega a los logs; la página lo quita de la barra). Para eso
  `GET /api/public/demo/cards/:id` también devuelve los enlaces de Apple/Google.
- El número de WhatsApp lo lee **el web** (`LANDING_WHATSAPP`, config de Pulumi `storehub:landingWhatsapp`); el API solo recibe
  `DEMO_TENANT_SLUG` (`storehub:demoTenantSlug`, por defecto `demo-storehub`). Sin número no hay botón (verificado).
- La página de plataforma solo tiene **un** botón principal (el del titular); la cabecera no repite el botón.
- Pase de Apple de la demo con `expirationDate` (24 h): toca `pass-data.ts`, `pass-builder.ts` y `apple-pass.ts` con una línea
  cada uno y solo cuando la tarjeta es demo.
- Íconos propios de la landing (`icon-32.png`, `icon-180.png`): la raíz de plataforma no tenía favicon (404 en consola).

Archivos que toca el cambio y que otra sesión también puede tocar:

| Archivo | Cambio |
|---|---|
| `packages/db/src/schema.ts` | 2 columnas en `loyaltyCards` (`demoExpiresAt`, `demoTokenHash`). |
| `packages/db/migrations/meta/_journal.json` | una entrada, `idx 40`, tag `0040_loyalty_demo_cards`, `when 1796470000000` (la sesión de tipos usa 0041-0043). |
| `apps/api/src/routes/loyalty-public.ts` | el alta de tarjeta pasa a `lib/loyalty/create-card.ts` (mismo comportamiento). |
| `apps/api/src/lib/loyalty/{install-state-sql,scheduled-notices}.ts` | las tarjetas demo no entran en campañas, reemisiones ni avisos programados. |
| `apps/api/src/lib/loyalty/{pass-data,pass-builder,apple-pass}.ts` | `expirationDate` solo para tarjetas demo. |
| `apps/api/src/{server,worker}.ts`, `lib/jobs/definitions.ts`, `lib/rate-limits.ts` | ruta nueva, trabajo nuevo, límites. |
| `apps/web/src/app/page.tsx` | solo la rama de plataforma y su metadata. |
| `docker-compose.yml` | servicio `demo-seed` y los máximos por IP de las suites. |
| `infra/applications/storehub/{index.ts,kubernetes/index.ts}` | claves `landingWhatsapp` y `demoTenantSlug`. |

Archivos nuevos: ver `git status`. Scripts: `scripts/landing-seed-showcase.mjs`, `landing-screenshots.mjs`, `landing-og.mjs`,
`browser-landing.mjs`, `landing-load.mjs`; API: `seed-demo-store.ts`, `demo-expire.ts`.

Qué falta y hace Kiro (los agentes no tocamos servidores):

1. Después del despliegue a staging: correr `cd /app/apps/api && npx tsx src/scripts/seed-demo-store.ts` en un pod del API (idempotente).
   El programa de Google de la demo se crea al arrancar el API (`syncAllGoogleClasses`) o al abrir el primer enlace.
2. `pulumi config set storehub:landingWhatsapp <número> -s <stack>` (sin número no hay botón).
3. Probar con un iPhone y un Android reales en staging: agregar la tarjeta, visita, canje, 4ª visita en Android, borrar la tarjeta,
   y qué muestra Wallet al caducar (anulada, `expirationDate`). Comprobar que Apple/Google aceptan la tarjeta de la demo y
   medir el pase de Apple real bajo ráfaga (en Compose no hay certificados).
4. Revisar la lista de "Próximamente" contra lo que esté en prod al promover (tipos de tarjeta y recorte de logo siguen en sus ramas).

## 16. Correcciones de la revisión de integración (2026-12-07)

| # | Qué se corrigió | Dónde | Prueba que falla sin el arreglo |
|---|---|---|---|
| 0 | Migración renumerada: `0040_loyalty_demo_cards`, `idx 40`, `when 1796470000000` (la sesión de tipos pasa a 0041-0043). Comentarios actualizados. | `schema.ts`, esta spec | `migrations-journal.test.ts`: idx consecutivos, `when` creciente, archivo por entrada, 0040 fija. |
| 1 | **La tienda demo no opera como tienda normal.** `resolveTenant` responde 404 si la tienda es la demo (slug configurado o `config.demo = true`). Es el único punto por donde entran las rutas de tienda: inscripción, recuperación, entregar tarjeta, páginas públicas, login y panel, por header, subdominio o dominio. La demo entra solo por `routes/loyalty-demo.ts` (sin `resolveTenant`); las rutas de pase y de Apple/Google son por id de tarjeta y siguen. El seed escribe directo en la base. | `middleware/tenant.ts`, `lib/loyalty/demo-logic.ts` | e2e `la tienda demo no funciona como tienda normal` (enroll, recover, info, login, panel con token de otra tienda, subdominio, `/t/demo-storehub`). Sin el arreglo: enroll da 201 y crea una tarjeta con correo y teléfono. |
| 2 | **Dominio propio nunca muestra la landing.** Si falla la tienda: 404 (API 404) o un mensaje neutro, sin marca, demo ni WhatsApp. | `app/page.tsx`, `lib/custom-domain-fallback.ts` | Unitaria + navegador: Host de dominio propio con la API apagada y con tienda inexistente. |
| 3 | **Privacidad exacta.** Textos: se borra de nuestros sistemas a las 24 h y en el celular queda vencida hasta que la quites. Al anular una tarjeta demo vencida, el último pase no lleva datos personales: Google recibe `accountName: null` y `messages: null` (el PATCH mezcla, omitir no borra); Apple no incluye el campo "Miembro" ni el último aviso. | `LandingDemo.tsx`, `LandingPage.tsx`, `lib/landing-demo.ts`, `pass-builder.ts`, `google-pass.ts`, `apple-pass.ts` | Unitarias de textos y de los constructores del pase. |
| 4 | **Primero el token, luego el bloqueo.** `visit` y `redeem` leen la tarjeta sin bloquear, validan el token y solo entonces hacen `SELECT ... FOR UPDATE`. | `routes/loyalty-demo.ts` | e2e: con la fila bloqueada por otra conexión, una visita con token ajeno responde 404 de inmediato (antes se quedaba esperando). |
| 5 | **Validar antes de consultar.** Formato del id y encabezado del token se revisan sin tocar la base; `loadDemo()` se guarda en memoria 10 s (`DEMO_CACHE_MS`; Compose usa 200 ms para que el e2e cambie la configuración). | `routes/loyalty-demo.ts`, `lib/loyalty/demo-loader.ts` | `landing-demo-routes.test.ts` (base inexistente: las peticiones mal formadas responden 404/400 sin error de base) y `landing-demo-loader.test.ts` (una consulta por ventana). |
| 6 | **IPv6 por /64.** Las rutas de la demo usan `keyGenerator` con `ipLimitKey` (mismo plugin de límites; IPv4 igual, `::ffff:a.b.c.d` como IPv4, IPv6 por prefijo /64). | `lib/rate-limits.ts` | `landing-demo-ip.test.ts`: 20 direcciones del mismo /64 agotan un límite. |
| 7 | **Sin seed, advertencia clara una sola vez** (al arrancar la API y una vez por causa), con el comando a correr. | `lib/loyalty/demo-loader.ts` | `landing-demo-loader.test.ts`. |

## 17. Probar todo lo que presume la página, sin tocar 5 veces "Simular una visita" (2026-12-07)

Regla del producto (AGENTS.md, "Two products"): esto es **Lealtad sola**. Nada de lo que sigue depende del POS ni lo menciona (sin
"cobrar", "caja", "venta", "punto de venta" en textos, botones, pruebas ni capturas).

### 17.1 Decisiones del dueño (2026-12-07)

1. "Simular una visita" se queda igual: un sello por toque.
2. Botón nuevo **"🎁 Ganar mi premio"**: llena la tarjeta **hasta la meta** (con 2 de 5 suma 3; con 0 suma 5), manda **un solo
   aviso**, el de premio (mismo texto que manda una tienda real en la visita que completa la meta), con un premio sin canjear otro
   toque llena otra ronda, tope de 3 premios por tarjeta.
3. Avisos simulados, sin datos reales (no se pide ni guarda cumpleaños, no cambia la última visita): **Cumpleaños**, **Te extrañamos**
   (con los días de la configuración del programa) y **Mandar una oferta** (textos de ejemplo fijos, sin texto libre).

### 17.2 Recorrido en la página

Debajo del paso "Agrégala a tu billetera", seis pasos, todos visibles (se puede saltar), botones de 44 px o más:

| # | Paso | Botón | Línea de cómo funciona en un negocio real |
|---|---|---|---|
| 1 | Suma una visita | Simular una visita | Es lo que pasa cuando un cliente te visita: su celular recibe el sello como notificación. |
| 2 | Gana tu premio | 🎁 Ganar mi premio | Con un toque llenas la tarjeta hasta la meta y llega el aviso del premio. |
| 3 | Canjéalo | Canjear premio | Al entregar el premio, el sello vuelve a empezar y llega el aviso del canje. |
| 4 | Recibe una oferta | Mandar una oferta | Tú escribes la oferta y la mandas a todos tus clientes desde tu panel. |
| 5 | Tu cumpleaños | Mandar aviso de cumpleaños | En tu negocio llega solo, el día de su cumpleaños, a la hora que elijas. |
| 6 | Te extrañamos | Mandar aviso de "Te extrañamos" | Llega solo cuando un cliente lleva N días sin venir. (N = días del programa; hoy 30.) |

Progreso como hoy: estrellas llenas (`puntos mod meta`; llenas cuando hay premio) y "Premios: N" (premios sin canjear).
Botones apagados con la razón al lado: tarjeta sin instalar → "Agrega la tarjeta a tu celular primero"; canjear sin premio →
"Gana tu premio primero"; cumpleaños y "Te extrañamos" ya enviados → "Ya lo probaste"; topes → mensaje en español.
Solo en Android se muestra "Te quedan N avisos con sonido hoy"; al llegar a 0: "Ya usaste los 3 avisos con sonido de hoy. Los
siguientes llegan a tu tarjeta sin sonido: ábrela en Google Wallet para verlos." El botón no se bloquea.

### 17.3 Endpoints (todos bajo `/api/public/demo/cards/:id`, mismas reglas de seguridad que visit y redeem)

Mismo orden de validación: formato del id y encabezado `x-demo-token` sin consultar, tienda demo (en memoria), token **sin bloquear**,
tope global, y solo entonces el bloqueo de la fila y el movimiento. Solo tarjetas demo de la tienda demo; cualquier otra: 404.

| Endpoint | Cuerpo | Qué hace |
|---|---|---|
| `POST …/win` | `{ requestId }` | Suma de golpe los sellos que faltan para la meta con `addStamp` (uno por sello, en una transacción, la fila bloqueada) y manda **un** aviso de premio. |
| `POST …/notice` | `{ kind: 'birthday' \| 'inactive' \| 'offer', requestId }` | Manda ese aviso a esa tarjeta. No toca puntos, ni `birth_date`, ni `last_scan_at`. |
| `GET …` y las respuestas de visit, redeem, win y notice | | Traen el estado ampliado (17.5). |

Con `requestId` repetido (doble toque, reintento) la respuesta es la primera (`replay: true`) y **no se vuelve a mandar** nada.

### 17.4 Qué se manda y por qué camino

- **Premio (win)**: `pushDispatcher.updateCard(id, undefined, { prizeEarned: true, earned: true })`, igual que el escáner cuando una visita
  completa la meta. Texto: `resolveNotifications(programa.notifications).prize.message`. Apple lo toma del último movimiento
  (el último sello cruza la meta); Google, de `addMessage`.
- **Cumpleaños y Te extrañamos**: `sendCardUpdate(id, undefined, { noticeText })` con
  `renderNotification(setting.message, { nombre, negocio, progreso… })` del programa demo, **igual que el último paso de `deliverNotice`**
  ("Último aviso" en Apple, `addMessage` en Google). Se usa el texto del programa aunque el aviso esté apagado en el programa
  (la demo existe para enseñarlo); los días de "Te extrañamos" son `inactive.days` del programa.
- **Oferta**: igual que el paso por tarjeta de `processCampaign`: `sendCardUpdate(id, renderCampaignMessage(texto, contexto))`
  (guarda la oferta en la tarjeta y la manda). Textos fijos, en orden rotativo, nunca iguales dos veces seguidas:
  1. `¡{nombre}, hoy 2x1 en capuchinos! Muestra tu tarjeta y aprovecha.`
  2. `{nombre}, solo esta semana: una galleta de regalo con tu café.`
  3. `¡Hola {nombre}! Llevas {progreso}. Ven hoy y te acercas a tu {premio}.`
  4. `{nombre}, este fin de semana: 15% de descuento en toda la carta.`

**Qué NO se reutiliza y por qué**
- `runNoticesTick` / `deliverNotice` completos: trabajan con filas de `loyalty_notice_log` (que lee el worker), con la fecha de cumpleaños
  y la última visita reales y con la cola. La demo no tiene cumpleaños ni escribe esas filas. Solo se reutiliza su último paso.
- `loyalty_campaigns`, `processCampaign`, `saveRenderedOffers`, `reachableSql`: crean campañas y las manda el worker a un programa
  completo, con texto libre. La demo manda un texto fijo a una sola tarjeta. Solo se reutiliza el render por tarjeta.
- `dailyLimitReached` (un sello por día): sigue sin llamarse en la demo.
- Tabla nueva: no. Cada aviso que manda la demo se anota como una fila de `audit_log` con `event_type = 'demo_notice'` y
  `payload = { kind, variant?, requestId? }`: el worker no la lee, la limpieza de las 24 h ya borra las filas de auditoría de la tarjeta
  y no hace falta migración. La fila se escribe dentro de la misma transacción que bloquea la tarjeta, así que el `requestId`
  y los contadores no se cruzan entre dos toques. No se guarda el texto (lleva el nombre).

### 17.5 Topes (por tarjeta y globales)

Por tarjeta (24 h de vida):

| Tope | Valor | Antes |
|---|---|---|
| Sellos ganados en total (visitas + "Ganar mi premio") | 3 × la meta (15 con meta 5) = **3 premios** | 12 sellos |
| Canjes | 3 | 3 |
| Cumpleaños | 1 | no existía |
| Te extrañamos | 1 | no existía |
| Ofertas | 6 (rotan entre los 4 textos) | no existía |
| Avisos enviados en total | 30 (máximo natural: 15 + 3 + 3 + 8 = 29) | no existía |
| Separación entre dos avisos de la misma tarjeta | 3 s | 3 s entre visitas |

El premio sin canjear no bloquea "Ganar mi premio" mientras no se pase de 3 premios; "Simular una visita" sí se detiene con un
premio sin canjear (como hoy).

Globales: los avisos nuevos cuentan igual que visitas y canjes. El tope de **300 acciones por minuto en todo el sitio** pasa a contar
**avisos enviados** (cada uno hace que el celular pida el pase otra vez) más tarjetas creadas, no movimientos de sellos
(un "Ganar mi premio" son 5 movimientos pero un aviso). Por IP: los tres botones nuevos usan el mismo límite que visit y redeem
(120 por hora; con la clave por /64 para IPv6).

### 17.6 Casos especiales

| Caso | Qué pasa | Prueba |
|---|---|---|
| Google: 3 avisos con sonido en 24 h | Se cuentan todos los avisos de la tarjeta (visita, premio, canje y los nuevos) con las filas `demo_notice` de las últimas 24 h. `soundsLeft = max(0, 3 − enviados)`. Solo en Android se muestra "Te quedan N…"; al pasar el límite se explica. El botón no se bloquea. | unitaria del conteo; e2e; navegador con Android |
| iPhone no vuelve a notificar con el mismo texto | Cumpleaños y Te extrañamos: una vez por tarjeta, luego "Ya lo probaste". La oferta rota entre 4 textos distintos. Si dos premios seguidos tuvieran el mismo texto, `sendCardUpdate` ya alterna un carácter invisible (`nextNoticeValue`). | unitaria de la rotación; e2e |
| Tarjeta sin instalar | Botones apagados con "Agrega la tarjeta a tu celular primero" (detección existente). El servidor también rechaza los avisos simulados (409). | unitaria; e2e; navegador |
| Vencida | 410 y no se manda nada. | e2e |
| Abuso | Topes de 17.5; solo la tarjeta de ese navegador (token) y solo la tienda demo; 404 con tarjetas reales. | e2e |
| Doble toque o reintento | `requestId`: un reintento devuelve la primera respuesta y no manda dos avisos; dos toques simultáneos, uno solo. | e2e |
| El worker no manda nada después | Ninguna fila en `loyalty_notice_log`, `birth_date` sigue vacío, `last_scan_at` no cambia con los avisos simulados. | e2e |
| Tiendas reales | Sin cambios; los conteos de tarjetas, movimientos y avisos de otras tiendas no se mueven. | e2e y navegador |

### 17.7 Qué cambia respecto a lo que ya está

- Instalación: la detección existente apaga los botones cuando `installed = 'no'` en cualquier celular (antes solo en iPhone). Eso es
  cierto en Android también: `no` significa que nunca abrió el enlace de Google, y el servidor no manda nada a esa tarjeta.
  `unknown` (abrió el enlace, Google aún no confirma) **no** apaga nada.
- `androidMaySkipSound` se reemplaza por `soundsLeft` (compatibilidad: `androidMaySkipSound = soundsLeft === 0`).
- Los tests de la demo que simulan un teléfono insertan el registro de iPhone o la apertura del enlace de Google, porque Compose no
  tiene Wallet.

### 17.8 Cómo quedó (2026-12-07)

- Los mensajes de resultado ("Premio ganado…", errores) y la línea de sonido de Android van **justo debajo del progreso**, arriba de los
  seis pasos, para que se vean en el celular sin bajar.
- Una tarjeta ya instalada se vuelve a leer cada 30 s (antes de instalarse, cada 4 a 10 s); cualquier toque muestra al instante que venció.
- Tope global: el conteo de acciones por minuto usa las filas `demo_notice` (avisos enviados) y las tarjetas creadas.
- Sin migración ni tabla nueva: cada aviso es una fila de `audit_log` (`event_type = 'demo_notice'`), que la limpieza de las 24 h ya borra.
- Pruebas: unitarias (`landing-demo-logic`, `landing-demo-notices`, web `landing-demo`), e2e (`landing-demo.e2e.test.ts`, 41 casos) y
  `scripts/browser-landing.mjs` (28 casos, escritorio, iPhone y Android emulados).
