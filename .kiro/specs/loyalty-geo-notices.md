# Avisos por ubicación en los pases de Lealtad — investigación y propuesta

Estado: **implementado en la rama `feat/loyalty-geo-notices`, sin desplegar** (2026-12). Investigación y diseño: Kiro 4. Implementación: Kiro 5 (sección 0). Las secciones 1 a 13 son la propuesta original; donde difieren de la sección 0, manda la sección 0.
Pregunta de Fernando: otros programas avisan al cliente cuando pasa cerca del local. ¿Se puede en nuestros pases y para qué tipos sirve?

Marcas: **[V]** verificado en una fuente citada. **[I]** inferido (de código, de varias fuentes o de lógica). **[?]** no pude verificarlo.
Alcance: solo **Lealtad sin POS**. Nada de esto depende de `pos*.ts` ni de `pos-loyalty.ts`.

## 0. Implementación (Kiro 5)

Marcas: **[V]** verificado con prueba o ejecución en Docker. **[NV]** no verificado.

### 0.1 Qué se hizo
- **Datos, sin migración.** `loyalty_programs.notifications.nearby = { enabled, message, location }`. El programa manda `enabled` y `message`; `location = {lat, lng, confirmedAt, address}` solo lo escribe `PUT /api/admin/loyalty/location` (`loyalty.manage`), que lo copia a todos los programas de la tienda con un solo `UPDATE` con `jsonb_set` (no pisa lo demás). El servidor conserva el punto cuando se guarda un programa; un formulario viejo o manipulado no lo mueve ni lo borra.
- **Cambio respecto a la propuesta (§7): el punto NO va en `tenants.config`.** `PUT /api/admin/settings` reemplaza `config` completo con los campos de su formulario (hoy manda branding, contact, social, meta, weekStart, modules, payments), así que cualquier clave nueva se borraría al guardar Configuración. Costo: el punto está repetido en cada programa de la tienda (un programa nuevo lo hereda, apagado). No se tocaron `settings.ts` ni la página de Configuración.
- **Pase.** `pass-builder.ts` calcula `PassData.nearby` con `nearbyForPass` (`packages/schemas/src/loyalty-nearby.ts`, funciones puras). Apple: `locations` con `relevantText` (sin `maxDistance`). Google: `merchantLocations` en el objeto; si el programa tiene punto pero la tarjeta no es elegible o está apagado, manda `null` para limpiar (como ya hace con `messages: null`). Programa sin punto: el PATCH es idéntico al de antes (el campo ni se envía). En la creación del objeto nunca se manda `null`.
- **Elegibilidad:** sellos (tarjeta activa, incluso con 0 sellos), descuento no vencido, cupón con usos y no vencido, cashback con saldo > 0 y sin vencer. Regalo: nunca (el servidor rechaza encenderlo). Bloqueada/anulada: nunca. **Demo:** `isDemoTenant(tenant)` (slug o `config.demo`), `demoExpiresAt` o tarjeta redactada: sin ubicación, decidido en `buildPassData`, no por configuración.
- **Texto:** máx. 60 caracteres **ya relleno**. Variables permitidas por tipo: sellos `{negocio} {faltan} {progreso} {premio}`, cupón `{negocio} {cupon} {usos} {vence}`, descuento `{negocio} {descuento} {vence}`, cashback `{negocio}`. Se quitaron `{nombre}` (se lee en pantalla bloqueada) y los importes (el saldo cambia sin reemisión). Se renderiza con `renderNotification`; si el texto queda vacío, usa una variable que esa tarjeta no puede llenar, o pasa de 60, se usa el texto por omisión del tipo (ver «Texto por omisión» abajo). El panel avisa y bloquea Guardar si el texto propio, con el nombre real de la tienda, pasa de 60.
- **Reemisión:** se reutiliza `pushDispatcher.refreshProgram` (job `loyalty-program-refresh` → `refreshProgramCards`). Se dispara al encender, apagar, cambiar el texto (con el aviso encendido), y al guardar un punto nuevo (solo los programas encendidos).
- **Interfaz:** Lealtad › Programa › Editar, sección «Cerca del local» (`NearbyUi.tsx`): bloque «Ubicación del local» (botón «Estoy en mi local», latitud y longitud editables, enlace al mapa, confirmación con `useConfirmDialog`, aviso si cambió la dirección de Configuración) e interruptor + texto del programa con vista previa. No se usó librería de mapas (sin dependencias nuevas).
- **Transparencia:** `NEARBY_PRIVACY_NOTE` se muestra en la página pública de registro (`/t/<slug>/loyalty`) solo con el aviso encendido (`GET /api/public/loyalty/enroll` devuelve `nearbyEnabled`) y como ayuda en el panel. **PENDIENTE DE REVISIÓN LEGAL antes de encenderlo en producción** (marcado en el código).
- **Script operativo nuevo:** `apps/api/src/scripts/reissue-card.ts <cardId>` reemite una sola tarjeta con el mismo `sendCardUpdate` (para el paso 1 del plan de staging).

#### Texto por omisión (Kiro 7, rama `fix/nearby-copy`; sustituye los textos de §5)
Dice que está cerca del negocio y anima a pasar. Con el nombre de la tienda (`tenants.name`) si cabe en 60 caracteres, si no sin nombre; nunca se corta una palabra. El texto del descuento tiene prioridad sobre el nombre.
- Sellos: «Estás cerca de {negocio}. ¡Pasa por tu sello!» (con premio pendiente: «¡Pasa por tu premio!»; falta 1: «¡Te falta 1 sello!»; metas en puntos: «¡Pasa a sumar puntos!»).
- Cupón: «Estás cerca de {negocio}. Tu cupón sigue vigente». Descuento: «Estás cerca de {negocio}. Tu {descuento} te espera» (si el descuento es muy largo, «Tu descuento te espera»). Cashback: «Estás cerca de {negocio}. Tienes saldo para usar».
- Sin nombre: «Estás muy cerca. ¡Pasa por tu sello!». Regalo: sin aviso.
- Cambiar estos textos no reemite nada al desplegar: `nearbyPassChanged` compara solo el texto guardado por el dueño, no el de omisión. Cada pase toma el texto nuevo en su siguiente actualización (por otro motivo). `relevantText` no es campo con `changeMessage`: la reemisión sigue silenciosa (`nearby-silent-reissue.test.ts`).
- Panel: el campo vacío muestra el texto automático como placeholder; sin textos de ayuda sobre variables ni privacidad (la nota de privacidad queda solo en la página de registro del cliente).

### 0.2 Cuántas actualizaciones dispara y en cuánto tiempo
Una por tarjeta activa «alcanzable» del programa (`reachableSql`), en lotes de 10 por segundo (`LOYALTY_PUSH_RATE_MAX/MS`). Cada tarjeta: 1 push APNs por iPhone registrado y 1 PATCH a Google si Android no está descartado. Xalli, ~320 tarjetas: ≥ 32 s de espera entre lotes más el tiempo de cada firma; del orden de 1 a 2 minutos [NV en producción, estimación]. Cuántos dispositivos Apple hay por tarjeta no se consultó.

### 0.3 Reemisión silenciosa
- [V] `nearby-silent-reissue.test.ts`: arma el pase real (filas simuladas → `buildPassData` → `buildApplePass` firmado con certificado de prueba) apagado y encendido. `pass.json` es idéntico salvo `locations`; los campos con `changeMessage` (`offer`, `notice`) tienen el mismo valor; apagado equivale exactamente al pase de antes de la función. Cambiar texto o punto tampoco toca campos.
- [V] El mismo caso en `loyalty-nearby.e2e.test.ts` con filas escritas por la API real en Postgres.
- [V] Google: el objeto solo gana `merchantLocations`; sin `messages` ni `notifyPreference` nuevos. `updateGoogleObject` solo notifica con una oferta de campaña (`notify`), que una reemisión no trae.
- [NV] Que un iPhone real no muestre nada al recibir el pase con `locations` nuevas. Es el objetivo del plan de staging.

### 0.4 Lo que no cubre
- Un cupón o descuento que **vence por fecha** sin que nadie reemita: el pase sigue llevando `locations`. Apple y Google lo mueven a vencidos por sí solos; si el teléfono lo sigue sugiriendo es [NV] (§8.6).
- Un saldo de cashback que vence por fecha: el trabajo `expiring`/vencimiento reemite al vencerlo (existente); no se verificó que el pase pierda la ubicación en ese caso [NV].
- Google: que `merchantLocations: null` limpie el arreglo, y que Nearby llegue de verdad [NV].
- Apple y Google reales no están en Docker Compose (sin certificados): lo verificado es el contenido del pase, no su entrega.

### 0.5 Plan de prueba en staging (lo ejecutan Fernando y Kiro integrador)
Requisitos: iPhone real con una tarjeta de staging instalada, un programa de staging con pocas tarjetas, el tag/imagen con esta rama en staging. Nunca en producción.
1. **Preparar.** Anota el `cardId` de la tarjeta del iPhone y cuántas tarjetas alcanzables tiene el programa. Si el programa tiene tarjetas de otras personas, usa un programa de prueba solo con las tuyas. Respaldo previo (`pg_dump`) según la práctica habitual.
2. **Guardar el punto sin encender nada.** En Lealtad › Programa › Editar › «Cerca del local»: en el celular, estando donde quieras la prueba, «Estoy en mi local» → Guardar ubicación. El punto se copia a **todos** los programas de la tienda de staging. Esto **no** reemite nada mientras ningún programa tenga el aviso encendido. Comprobar en la base: `notifications->'nearby'->'location'` presente.
3. **Una sola tarjeta primero.** Encender el aviso reemite **todas** las tarjetas alcanzables del programa (no hay reemisión de una sola tarjeta por la interfaz), así que el aislamiento se hace con el programa: usa un programa de staging en el que solo tu tarjeta sea alcanzable (programa de prueba nuevo con solo tu tarjeta; en staging, `loyaltyMultiProgram` si ya hay otro del mismo tipo). Antes de encender, cuenta las tarjetas con `select count(*) from loyalty_cards where program_id = '<id>' and status = 'active'`.
   - Enciende el aviso (interruptor + Guardar). Con el iPhone **bloqueado, con sonido** y la tarjeta en Wallet, espera 2 minutos. **Esperado: ninguna notificación, sonido ni vibración.** Abre la tarjeta: sellos, «Oferta» y «Último aviso» sin cambio.
   - Para repetir la reemisión de esa tarjeta sin tocar el programa (p. ej. tras cambiar el texto en la base o para probar el caso Android): `kubectl exec -n storehub-staging deploy/<api> -- sh -c 'cd /app/apps/api && npx tsx src/scripts/reissue-card.ts <cardId>'`.
   - Si suena o muestra algo: apagar de inmediato (paso 7) y no seguir.
4. **Programa completo.** Solo si el paso 3 fue silencioso: enciende en el programa de staging con más tarjetas. Mira los logs del worker (`loyalty program refreshed`) y que ningún dispositivo reciba aviso.
5. **Sugerencia en pantalla de bloqueo (iPhone).** Ajustes › Privacidad › Localización › Wallet = «Al usar la app» y, en la tarjeta, «Sugerir en pantalla de bloqueo» activo. Acércate al punto (o fíjalo en tu ubicación actual con «Estoy en mi local»). Esperado: la tarjeta aparece sugerida con el texto, sin sonido. Anota distancia aproximada, tiempo y si repite. Prueba también: apagar «Sugerir en pantalla de bloqueo» (debe dejar de aparecer), una tarjeta anulada (no debe aparecer) y, si hay, un cupón vencido.
6. **Android.** Tarjeta guardada en Google Wallet con notificaciones de Wallet activas y ubicación precisa «siempre» para Google Wallet. Mismo punto. Esperado: notificación de Google Nearby con el texto de Google (puede no llegar: hay reportes). Comprueba además que apagar el aviso y reemitir la limpia (`merchantLocations: null`); si Google responde error en el PATCH, mira los logs `[google-wallet] PATCH objeto falló`.
7. **Apagar y revertir.** Desmarcar «Mostrar la tarjeta…» y Guardar: reemite todas las tarjetas sin `locations` (Apple) y con `merchantLocations: null` (Google). Quitar el punto no está en la interfaz; el aviso apagado ya no lo usa. Revertir completo: desplegar la versión anterior no borra los datos (el campo extra de `notifications` lo ignora cualquier versión previa) y los pases ya emitidos con ubicación se limpian apagando antes de bajar la versión.

### 0.6 Pruebas corridas
- API: `tsc` sin errores; `vitest` 730/730 tras rebase sobre `origin/main` (incluye `nearby-logic` y `nearby-silent-reissue`); web 124/124. e2e y navegador se corrieron antes del rebase.
- e2e en Docker (imagen de producción de API y worker): `loyalty-nearby.e2e.test.ts` 13/13 (permisos, validación, guardado, reemisión encolada, pase real). Suite completa: todo pasó salvo lo que falló por el entorno local: el límite de inicios de sesión por IP (se reinicia la API) y los archivos que leen Redis con `E2E_REDIS_URL` (puerto 44141).
- Navegador (`scripts/browser-loyalty-nearby.mjs`, web de producción): 11/11 en 1280 px y 390 px. `browser-mobile-audit.mjs`: todas las rutas a 360 px sin problemas; el paso «Carrito en computadora» no encontró productos en el POS local (no toca Lealtad; no investigado) [NV].

### 0.7 Fase 2 (no implementado)
- **Cliente que vive o trabaja junto al local** (§8.3 c): quitar `locations` a tarjetas con visita reciente y reponerlas después. Requiere reemisión programada por tarjeta. Observar quejas primero.
- Varias sucursales (hasta 10 puntos por pase), mapa para arrastrar el punto, geocodificación como sugerencia, quitar el punto desde la interfaz, reemisión al vencer cupón/descuento por fecha, tarjeta de regalo opcional.

---

## 1. Respuesta corta

Sí se puede, **sin app propia y sin que StoreHub reciba la ubicación del cliente**. Se meten las coordenadas del local dentro del pase y el teléfono decide solo cuándo mostrarlo. Pero es una **sugerencia pasiva del sistema**, no un aviso que nosotros mandemos:

| | iPhone (Apple Wallet) | Android (Google Wallet) |
|---|---|---|
| Qué ve el cliente | El pase aparece **sugerido en la pantalla de bloqueo**, con nuestro texto. Sin sonido ni vibración. [V] | Una **notificación** de Google. El texto lo pone Google, no nosotros. [V] |
| Texto | Lo definimos nosotros (`relevantText`). [V] | No se puede cambiar. [V] |
| Radio | Chico (del orden de 100 m), lo decide Apple; `maxDistance` solo puede **achicarlo**. [V] | Lo decide Google, junto con cuánto tiempo debe quedarse el cliente. [V] |
| Ubicaciones por pase | 10. [V] | 10 por clase y 10 por objeto. [V] |
| Lo que debe tener el cliente | Permiso de ubicación de Wallet ("Al usar la app") y "Sugerir en pantalla de bloqueo" activo en ese pase. [V] | Notificaciones de Wallet activadas y ubicación **precisa y "siempre"** concedida a Google Wallet. [V] |
| ¿Sabemos cuándo pasó cerca? | **No.** | **No.** |

Dos límites importantes que cambian lo que se le puede prometer a un negocio:

1. **No hay forma de medir** cuántos avisos se mostraron, a quién ni si vinieron por eso (sección 6).
2. **En Android el permiso que pide Google es pesado** (ubicación precisa siempre activa). Es probable que pocos clientes lo tengan concedido [I]. Además hay reportes públicos de que las notificaciones cercanas no llegan aun con todo bien configurado [V que existen; no pude abrirlos, ver sección 12].

## 2. Cómo funciona hoy cada plataforma

### 2.1 Apple Wallet

- `locations`: arreglo de **hasta 10** objetos con `latitude`, `longitude`, `altitude` opcional y `relevantText` opcional. [V] ([Pass.locations, JSON de la documentación de Apple](https://developer.apple.com/tutorials/data/documentation/walletpasses/pass.json))
- `maxDistance` (metros): "el sistema usa **la menor** entre este valor y la distancia por omisión". Solo sirve para achicar. [V] (misma fuente)
- Para `storeCard`, `coupon` y `generic`, si el pase lleva cualquier dato de relevancia **debe** llevar `locations`. [V] ([Showing a pass on the lock screen](https://developer.apple.com/tutorials/data/documentation/walletpasses/showing-a-pass-on-the-lock-screen.json))
- **`storeCard`: sin fecha relevante, solo ubicación, radio chico, "relevante si coincide cualquier ubicación".** Radio chico = del orden de cien metros; "el radio exacto es un detalle de implementación y puede cambiar". [V] ([Apple, Pass Design and Creation, tabla 4-2, documento archivado](https://developer.apple.com/library/archive/documentation/UserExperience/Conceptual/PassKit_PG/Creating.html))
- La relevancia es **pasiva**: "no presenta alertas ni publica notificaciones" (a diferencia de la notificación que se genera cuando el pase se actualiza). [V] (misma fuente de Apple)
- Texto: Apple pide describir **por qué** es relevante en ese lugar; **no** incluir el nombre de la organización ni instrucciones al usuario ("Canjea este pase en XYZ"). [V] (misma fuente de Apple)
- No hay límite de caracteres documentado; iOS puede truncar en la pantalla de bloqueo. [V] ([PassKit, ayuda](https://help.passkit.com/en/articles/2010114-how-many-locations-will-trigger-a-lock-screen-message))
- El simulador de iOS **no** muestra relevancia: hay que probar en un teléfono real. [V] (Apple, mismas dos fuentes)
- Permiso: en el teléfono, Ajustes > Privacidad > Localización > Wallet > "Al usar la app", y en cada pase la opción "Sugerir en pantalla de bloqueo" ("mostrar el pase según la hora o la ubicación"). [V] ([Apple Support, Manage your passes in Wallet](https://support.apple.com/guide/ipod-touch/manage-passes-iph46f49b562/ios)) Qué valor trae por omisión y cuándo iOS pide el permiso: [?].
- Cambiar `locations` se hace **actualizando el pase** (Apple: "la información de relevancia puede cambiar cuando el pase se actualiza"). [V] (Apple, tabla 4-2)

**Qué cambió en iOS 17 / 18 / 26 / 27 (lo que pude confirmar y lo que no):**

- iOS 18: `relevantDate` quedó **obsoleta**; el reemplazo es `relevantDates` (intervalos). [V] (Apple, Pass.json; [Spatie](https://github.com/spatie/laravel-mobile-pass/blob/main/docs/apple-wallet/pass-relevance.md) lo ubica en iOS 18 y dice que iOS 17 o menor ignora `relevantDates`). La documentación vigente limita la fecha a boleto de avión, entrada de evento y `generic`; **no a `storeCard`**. [V] (Apple, "Showing a pass on the lock screen"). Para nuestros pases no cambia nada: ya no teníamos fecha relevante.
- iOS 18.1.1: reporte en el foro de Apple de que la pantalla de bloqueo muestra "Nearby" en vez de la hora de salida en pases de abordar. Afecta a pases con fecha, no a `storeCard`. [V que el reporte existe: [foro 769909](https://developer.apple.com/forums/thread/769909); no pude abrirlo completo]
- iOS 26 beta: reporte de que los pases dejaron de aparecer cerca de **iBeacons**. [V que existe: [foro 799367](https://developer.apple.com/forums/thread/799367); no pude abrirlo]. No usamos beacons ni propongo usarlos (requieren hardware).
- iOS 27 (WWDC26, "What's new in Wallet"): estilo nuevo `posterGeneric`, 4 códigos de barras nuevos y `featuredActions`. **Nada sobre ubicación.** [V] ([transcripción](https://developer.apple.com/videos/play/wwdc2026/209/))
- **No encontré evidencia de que Apple haya cambiado o quitado la relevancia por ubicación (GPS) para `storeCard` en iOS 17, 18, 26 ni 27.** Fernando mencionó que Apple modificó la relevancia por ubicación; no lo pude confirmar ni descartar con fuentes oficiales. [?] Por eso la prueba en un iPhone real con la iOS actual es obligatoria antes de vender nada (sección 11).

### 2.2 Google Wallet

- La función se llama **Nearby Notifications** y se activa con `merchantLocations` en la clase y/o el objeto. Hasta 10 por clase y 10 por objeto. Google decide qué tan cerca y cuánto tiempo debe quedarse el cliente, y **Google controla el texto**. [V] ([Google, Trigger Push Notifications](https://developers.google.com/wallet/retail/loyalty-cards/use-cases/trigger-push-notifications))
- Requiere que el usuario tenga notificaciones activadas y haya dado a Google Wallet ubicación **precisa y siempre activa**. [V] (misma fuente)
- Comportamiento: notificación fija que se puede descartar; al salir del lugar desaparece; al tocarla abre el pase. [V] (misma fuente)
- El campo viejo `locations` (`LatLongPoint`) está **obsoleto y "no soportado para activar notificaciones geográficas"** en `LoyaltyClass`, `LoyaltyObject`, `GiftCardObject`. `merchantLocations` lo reemplaza. [V] ([LoyaltyObject](https://developers.google.com/wallet/reference/rest/v1/loyaltyobject), [LoyaltyClass](https://developers.google.com/wallet/reference/rest/v1/loyaltyclass)). En `OfferObject` el campo `locations` aparece sin la marca "obsoleto" pero con la misma nota de no soportado. [V] ([OfferObject](https://developers.google.com/wallet/reference/rest/v1/offerobject))
- `MerchantLocation` solo tiene `latitude` y `longitude`: sin texto ni radio. [V] ([MerchantLocation](https://developers.google.com/wallet/reference/rest/v1/MerchantLocation))
- Existe también en `GenericClass`/`GenericObject`, `OfferObject` y `GiftCardObject`. [V] (referencias REST de cada recurso). **No usamos esas clases**: todos nuestros tipos van como `LoyaltyClass`/`LoyaltyObject` (`google-pass.ts`, `buildClassPayload`, `buildObjectPayload`). [V, código]
- No vi en la documentación que dependa de un acuerdo especial con Google. Lo normal del emisor (clase aprobada) aplica. [I, la documentación no menciona ningún requisito extra]
- Hay reportes abiertos en el Issue Tracker de Google: "merchantLocations verificadas en clase y objeto, las notificaciones cercanas nunca llegan" ([569667442](https://issuetracker.google.com/issues/569667442), [571344682](https://issuetracker.google.com/issues/571344682)). Solo pude leer los títulos y fragmentos de la búsqueda; el sitio pide inicio de sesión. [?] Si el problema es general o de esas cuentas.
- Hubo un apagón anterior: en julio de 2020 Google apagó las notificaciones por geocerca y dijo que volverían con otro método (según PassKit). [V que PassKit lo escribió: [ayuda de PassKit](https://help.passkit.com/en/articles/2010114-how-many-locations-will-trigger-a-lock-screen-message)]. Esto es historia, el campo actual es otro.
- Límite de frecuencia de Nearby: PassKit dice 4 por día [V que lo dice, es un proveedor, no Google: [PassKit](https://help.passkit.com/en/articles/12441270-gps-location-notifications-google-wallet-vs-apple-wallet)]. La documentación de Google solo da el límite de 3 notificaciones por 24 h para **mensajes y actualizaciones**, no para Nearby. [?] El de Nearby.

### 2.3 Qué hacen los programas comparables

Todos los que pude contrastar usan **la función nativa de la billetera**, no una app propia con geocercas:

- **Loopy Loyalty**: "usted no envía el mensaje; es el teléfono el que reconoce que está en un lugar relevante". Dice que las ubicaciones por GPS son **solo Apple Wallet**. [V] ([Loopy](https://docs.loopyloyalty.com/en/articles/974020-understanding-location-based-messages))
- **PassKit**: Apple con texto propio, Google con notificación fija de Google. Dice explícitamente que no recibe la ubicación del usuario ni sabe cuándo se mostró. [V que lo afirma: [PassKit](https://help.passkit.com/en/articles/4230916-triggering-a-location-based-message)]
- **PassNinja**: misma tabla que arriba; "sin callback ni analítica". [V que lo afirma: [PassNinja](https://www.passninja.com/blogs/pass-alerts/location-and-geofencing-reference)]
- **Boomerangme**: su página comercial habla de "PUSH automáticos a 100 m". Su documentación aclara que es la función de Wallet: en Google "Google fija el texto y la distancia; el radio de 100 m aplica solo a iPhone" ([docs](https://docs.boomerangme.cards/geolocations/geolocations/how-to-access-locations-section)), y un texto en su tablero de peticiones dice que "los avisos no los manda nuestro servidor, la tarjeta lleva coordenadas y mensaje y el sistema decide" ([tablero](https://bmrng.canny.io/roadmap/p/geopush-needs-smarter-controls)). **El marketing ("push") exagera**: en iPhone es una sugerencia pasiva.
- **Stamp Me**: dice que soporta geofencing con recordatorios en la billetera ([ayuda](https://help.stampme.com/en/articles/16769845-what-is-a-member-code-and-how-does-it-work)). No encontré más detalle. [?]
- **Pushwoosh**: si el cliente tiene la app del negocio, se puede combinar con geocerca de la **app**; para solo pase, no. [V] ([Pushwoosh](https://www.pushwoosh.com/blog/wallet-pass-lock-screen-locations/)). StoreHub no tiene app: esa vía no aplica.

Cifras de radio de terceros (100 m Apple, 150 m Google) son **de proveedores**, no de Apple ni Google. No las usaría en un texto al cliente. [I]

**Problema real ya documentado por un competidor:** en el tablero de Boomerangme un negocio pide control porque a los clientes que **viven o trabajan junto al local** les llega el aviso "todos los días, varias veces y hasta de noche" y eso lleva a que borren la tarjeta. [V que existe la petición: [tablero](https://bmrng.canny.io/roadmap/p/geopush-needs-smarter-controls)]. Es el caso límite 8.3.

## 3. Lo que tenemos hoy (lectura de código, rama = `main` a0cc6d4)

| Cosa | Hoy | Fuente |
|---|---|---|
| Estilo Apple de **todos** los tipos | `storeCard` (sellos, descuento, cupón, regalo, cashback). No usamos el estilo `coupon` de Apple. | `apple-pass.ts`, `pass.type = 'storeCard'` |
| Clase/objeto Google de **todos** los tipos | `LoyaltyClass` + `LoyaltyObject`. Una clase por programa, un objeto por tarjeta. | `google-pass.ts`, `buildClassPayload`, `buildObjectPayload` |
| Tipos de tarjeta | `stamps`, `coupon`, `cashback`, `gift`, `discount` | `packages/schemas/src/loyalty-card-types.ts` |
| Ubicación del local | **No hay coordenadas.** Solo `tenants.config.contact.address`, texto libre opcional, editado en Configuración. | `packages/schemas/src/index.ts` (`tenantConfigSchema.contact`), `settings/page.tsx` |
| Reemisión de pases ya instalados | Trabajo `programRefresh` → `refreshProgramCards`: recorre las tarjetas activas "alcanzables" en lotes (10 por segundo por defecto, `LOYALTY_PUSH_RATE_MAX/MS`) y llama `sendCardUpdate`. Hoy lo disparan el cambio de apariencia del programa (`passLookChanged`, `loyalty-admin.ts`) y el cambio de logo de la tienda (`logo-events.ts`). **Se reutiliza tal cual.** | `campaigns.ts`, `worker.ts`, `push-dispatcher.ts` |
| Apple al actualizar | Una notificación push APNs vacía por dispositivo registrado; el teléfono vuelve a pedir el pase. | `apns.ts`, `push-dispatcher.ts` |
| Google al actualizar | `PATCH` al objeto (`updateGoogleObject`); la clase solo se toca con `syncGoogleClass`. | `google-pass.ts` |
| Textos con variables | `renderNotification` con `{nombre} {negocio} {faltan} {premio} {progreso} {saldo} {cupon} {descuento} {vence}` (según el tipo), tope `NOTIFICATION_MESSAGE_MAX = 150`. Guardados en `loyalty_programs.notifications` (JSON). **Se reutiliza.** | `packages/schemas/src/loyalty-notifications.ts` |
| Tienda demo de la landing | `isDemoTenant(tenant)`; las tarjetas vencidas se "redactan" (`isRedactedDemoCard`). | `demo-logic.ts`, `pass-builder.ts` |
| Tarjetas bloqueadas, anuladas, cupón usado | `voided: true` en Apple, `state: 'EXPIRED'` en Google. | `pass-builder.ts` |
| Android en producción | A 2026-11-30 "ninguna tarjeta de prod está guardada en Google Wallet todavía" (TECH_DEBT). **Hay que volver a revisarlo**: hoy puede haber cambiado. | `TECH_DEBT.md` |
| Aviso de privacidad / texto de inscripción | En el repo web no encontré un aviso de privacidad de inscripción de clientes (solo el texto de la demo de la landing, `landing.md` §8). Solo busqué con `grep` por "privacidad". [?] | `.kiro/specs/landing.md` |

## 4. Qué tipos de pase se benefician

Regla de diseño: **mostrar el pase cerca del local solo si el cliente puede hacer algo útil con él ahí**. Se decide al armar el pase (y se corrige en cada reemisión que ya ocurre: sello, canje, uso de cupón, gasto de saldo).

| Tipo | ¿Ubicación? | Razón | Cuándo se quita |
|---|---|---|---|
| **Sellos** | **Sí** (el caso principal) | Es la tarjeta que el cliente olvida mostrar. Mejor con mensaje según progreso: premio pendiente, o "te falta 1 sello". | Tarjeta bloqueada/anulada. Nunca por falta de sellos: una tarjeta con 0 sellos también sirve ("aquí sumas tu primer sello"). |
| **Descuento permanente** | **Sí** | El descuento aplica en cada visita; recordarlo tiene valor mientras no venza. | Vencido (`expiresAt`), bloqueado. |
| **Cupón** | **Sí, solo mientras sirva** | Un cupón vigente con usos es el mejor caso (acción concreta). Un cupón usado o vencido que sigue avisando sería falso. | Al usarse el último uso (ya hay reemisión), al vencer (ver 8.6), bloqueado. |
| **Cashback** | **Sí, solo con saldo > 0** | Con saldo hay motivo para venir; sin saldo, el único motivo es acumular, que ya cubre "tu tarjeta está aquí". | Saldo 0 y mensaje sin cantidad (ver 5). |
| **Tarjeta de regalo** | **No por omisión** (opcional) | La compró o recibió alguien para un uso puntual; el saldo lo conoce el cliente y a menudo se gasta una vez. Sin saldo no hay nada que hacer; con saldo vencido sería un aviso falso. | Siempre con saldo 0 o vencido. Recomiendo dejarla fuera y que el negocio pueda encenderla. |

Por qué una sola regla por programa (no por tarjeta) en la interfaz: el negocio ve **un interruptor por programa**; la elegibilidad por tarjeta es automática.

## 5. Texto que ve el cliente

- **Solo iPhone**: en Android no se puede personalizar. La pantalla de Configuración debe decirlo.
- Un texto por programa, guardado en `loyalty_programs.notifications.nearby = { enabled, message }`, mismo formato que los demás avisos, mismas variables y misma función de render. **Reutiliza** `renderNotification`, `NOTIFICATION_VARIABLES` y el editor de avisos del panel. No reutilizamos "Oferta"/"Último aviso" porque esos son campos con `changeMessage` que **notifican**; la relevancia no es un campo.
- Longitud: **máximo 60 caracteres** (tope propio, más estricto que el de 150 de los otros avisos), recomendado ≤ 40, porque iOS trunca y no hay límite oficial [V, PassKit]. Se valida al guardar.
- (Reemplazada por la sección 0: el nombre del negocio SÍ se permite, con `{negocio}`; el nombre del cliente no.)
- **Valores por omisión que no prometen nada falso** (el texto se evalúa por tarjeta al armar el pase):
  - Sellos, premio pendiente: "Tienes un premio por canjear" (solo si hay premio pendiente de verdad).
  - Sellos, falta 1: "Te falta 1 sello para tu premio".
  - Sellos, resto: "Aquí sumas sellos en tu tarjeta".
  - Descuento: "Tu descuento aplica aquí".
  - Cupón (vigente, con usos): "Tienes un cupón disponible".
  - Cashback (saldo > 0): "Aquí acumulas y usas tu saldo". Sin importe: el saldo puede cambiar sin reemisión y el texto no debe contradecirlo.
  - Si el negocio escribe un texto propio, ese se usa para todas las tarjetas elegibles; las variables vacías (por ejemplo `{faltan}` sin premio) hacen que se use el valor por omisión del tipo, no un texto con un hueco.
- No prometer "te avisamos cuando pases": **no sabemos cuándo pasa** (sección 6). En Configuración: "Tu cliente verá su tarjeta sugerida en el teléfono cuando esté cerca de tu local".

## 6. Qué necesita el cliente y qué NO podemos controlar ni medir

Necesita (todo es del cliente, no nuestro):

- **iPhone**: la tarjeta en Apple Wallet; permiso de ubicación a Wallet; "Sugerir en pantalla de bloqueo" activo en ese pase; iOS decide el momento. [V, sección 2.1]
- **Android**: la tarjeta en Google Wallet; notificaciones de Wallet activas; ubicación precisa "siempre". [V, sección 2.2]

No podemos controlar ni medir (verificado en la documentación de Apple/Google y en la de PassKit, PassNinja y Loopy; no hay API de Apple ni de Google que lo informe):

- **Cuándo ni cuántas veces se mostró** el aviso. No hay evento, ni callback, ni contador. [V que ninguna fuente documenta uno]
- **A quién** se le mostró, ni si tocó la sugerencia.
- Si el cliente tiene los permisos concedidos.
- El radio exacto, el momento y la repetición.
- Que iOS o Google decidan no mostrarlo ("Apple se queda con la decisión final", Pushwoosh; Apple: radio "detalle de implementación").

Por lo tanto **no se prometen** métricas como "avisos enviados", "clientes alcanzados" ni "visitas por el aviso". Lo único medible es **indirecto y no causal**: visitas (escaneos) de tarjetas de programas con y sin la función. Si Fernando quiere medirlo de verdad, hace falta un grupo de control (parte de las tarjetas sin ubicación); eso es decisión de producto y no está en esta propuesta.

## 7. Coordenadas: de dónde salen

Hoy solo hay `contact.address` en texto libre. Nuevo dato propuesto: `tenants.config.contact.location = { lat, lng, setAt }` en el mismo JSON de la tienda (sin migración de tablas). **Una tienda = un local = un punto.**

| | A. Geocodificar la dirección | B. El negocio marca el punto |
|---|---|---|
| Ventaja | Cero pasos para el negocio. | Exacto: lo confirma quien conoce el local. |
| Riesgo | Dirección vacía, sin número, sin colonia o mal escrita da un punto equivocado **sin que nadie lo note**, y el pase sugeriría a clientes en otro lugar. Calidad para direcciones de México: [?] sin probar. | Un paso más para el negocio. |
| Costo | Servicio externo. OpenStreetMap Nominatim: máximo 1 petición por segundo, se debe identificar la aplicación con User-Agent y no es para uso intensivo [V, [política de uso](https://operations.osmfoundation.org/policies/nominatim/)]. Los geocodificadores comerciales (Google, Mapbox) piden llave y tienen términos sobre guardar resultados: [?] sin revisar. | Sin servicio externo en la opción mínima. |
| Dependencia nueva | Sí (servicio). | Mínima: ninguna. Mapa interactivo: sí (librería; el repo hoy no tiene ninguna, `package.json` sin leaflet/maplibre/mapbox). |

**Recomendación: B**, en dos niveles:

1. **Primera versión (sin dependencias nuevas)**: en el panel de Lealtad, botón **"Estoy en mi local: usar mi ubicación actual"** (geolocalización del navegador, desde el celular o la computadora del dueño dentro del local), más campos de latitud y longitud editables, y un enlace "Ver en el mapa" que abre el punto en el mapa del teléfono para que el dueño lo confirme. Pegar un enlace de Google Maps también puede rellenar los campos (extraer coordenadas) [I, formato de enlace sin verificar].
2. **Después, si se justifica**: mapa para arrastrar el punto (requiere elegir librería y proveedor de mosaicos; decisión aparte).

Geocodificar (A) solo como **ayuda opcional** futura que sugiere un punto, nunca como valor que se guarda sin confirmación.

**Validación**:

- Número válido, latitud −90..90, longitud −180..180, no (0, 0).
- Dentro de un rectángulo razonable de México (aprox. lat 14–33, lng −119 a −86): si cae fuera, rechazar con "Ese punto no está en México. Revisa la ubicación." [I, cobertura de las tiendas hoy: todas en México]
- El negocio debe **confirmar** el punto con un botón explícito antes de poder encender el interruptor. Sin punto confirmado, el interruptor está apagado y no se puede encender.
- Si se cambia `contact.address` después de confirmar el punto, el panel muestra "Cambiaste la dirección. Confirma que el punto sigue en tu local" (se guarda un resumen de la dirección con la que se confirmó). No se apaga solo.
- Nunca se imprimen las coordenadas en logs (son datos de la tienda, no del cliente, pero sin razón para ensuciar logs).

**Varias sucursales**: hoy una tienda tiene un solo `contact` y por lo tanto un solo punto. Apple permite 10 por pase y Google 10 por objeto, así que el tope técnico no es el problema. El modelo (varias direcciones por tienda) **no existe** y es decisión de producto (pregunta 5). El diseño guarda `location` como objeto único; pasar a lista después es un cambio de esquema del JSON y de la regla "las 10 más cercanas", fuera de alcance.

## 8. Casos límite

| # | Caso | Qué pasa y qué hacemos |
|---|---|---|
| 8.1 | **Dirección vacía o mal escrita** | No se geocodifica nada. El punto lo confirma el negocio. Sin punto confirmado no se puede encender. Un punto equivocado es culpa del negocio, pero el panel muestra el punto en un mapa/enlace antes de confirmar. |
| 8.2 | **La tienda cambia de domicilio** | Al guardar un punto nuevo se dispara la reemisión de **todos** los programas de esa tienda con la función encendida (mismo patrón que `onStoreLogoChanged`). Hasta que cada teléfono recoja el pase nuevo, el viejo sigue sugiriéndose en el domicilio anterior: sucede con teléfonos apagados, sin conexión o con la tarjeta ya sin registro de push. No hay forma de forzarlo. Se avisa al dueño: "Algunos clientes pueden seguir viendo el aviso en el domicilio anterior hasta que su teléfono actualice la tarjeta". |
| 8.3 | **Cliente que vive o trabaja junto al local** | En iPhone la sugerencia es **silenciosa**, sin sonido ni vibración [V], pero aparecerá cada vez que esté cerca; no podemos controlar la frecuencia [V, sin parámetro]. En Android es una notificación fija; Google decide permanencia y repetición [V]. **Mitigaciones reales**: (a) el cliente puede apagar "Sugerir en pantalla de bloqueo" en ese pase [V]; (b) el texto debe ser útil y no insistente; (c) **opcional, fase 2**: quitar `locations` de las tarjetas con visita hoy o en los últimos N días, y volver a ponerlas cuando se cumpla el plazo. Esto necesita una reemisión programada (como el aviso de "última visita", `scheduled-notices`) por cada tarjeta; añade actualizaciones. No se promete eliminar el problema, solo reducirlo. Sin esta fase, la función es "todo o nada" para el cliente. |
| 8.4 | **Tarjeta bloqueada, anulada o cupón usado** | La elegibilidad (sección 4) no genera `locations` y el pase reemitido las pierde. `voided` ya se envía hoy. |
| 8.5 | **Tienda demo de la landing** | **Nunca** lleva ubicación real, aunque la tienda tenga coordenadas guardadas. El constructor del pase la excluye por `isDemoTenant(...)` y por `redacted`, **en el código**, no solo por configuración. Prueba unitaria: demo con coordenadas → pase sin `locations` en Apple y sin `merchantLocations` en Google. |
| 8.6 | **Cupón vencido por fecha, sin reemisión** | Apple y Google ya mueven el pase a vencidos por sí solos (`setExpirationDate`; `validTimeInterval` en Google, hoy en el código). No sé si un pase vencido deja de sugerirse en la pantalla de bloqueo. [?] Se prueba en el iPhone real (sección 11). Mientras no se confirme, el texto del cupón no menciona fecha. |
| 8.7 | **Saldo (regalo/cashback) que vence sin reemisión** | `balanceExpiresAt` solo cambia lo que dice el pase al reemitir. Un pase con `locations` y saldo vencido seguiría mostrando "usa tu saldo". Mitigación: cashback sin importe en el texto (sección 5); la tarjeta de regalo queda **fuera por omisión** precisamente por esto. Si se enciende, el trabajo programado de vencimiento (`expiring`) debería disparar la reemisión que las quita: confirmar que lo hace antes de ofrecerla. [?] |
| 8.8 | **Android sin la función o sin el permiso** | El cliente de Android simplemente no recibe nada; el pase funciona igual. No es un error ni se registra. La Configuración dice que en Android depende de Google y de un permiso que el cliente debe dar. No se omite el trabajo de Android por ese motivo: se manda `merchantLocations` y se deja que Google decida. |
| 8.9 | **Solo Lealtad** | Todo se apoya en `loyalty_programs`, `tenants.config` y el panel de Lealtad. Nada del POS (ni `lib/loyalty/pos*.ts` ni `routes/pos-loyalty.ts`). La pantalla va en Lealtad, no en una sección que exista solo con POS. Verificar que Configuración (donde está la dirección) es accesible a una tienda solo con Lealtad; si no, el punto se captura en Lealtad. [?] |
| 8.10 | **Tarjetas aún no instaladas** | Sin cambios: `reachableSql()` ya decide a quién se reemite; las nuevas nacen con `locations`. |
| 8.11 | **Demasiadas actualizaciones de Google** | `locations` va en el objeto (no en la clase), así la elegibilidad por tarjeta es exacta. El `PATCH` por tarjeta ya existe en cada actualización: no agrega llamadas, solo campos. La clase no se toca, así que **no** se vuelve a mandar a revisión (`reviewStatus UNDER_REVIEW`). [I] |
| 8.12 | **Quitar la función** | Apagar el interruptor reemite igual que encenderlo (con `locations` vacío y `merchantLocations: []`). Que Google acepta `[]`/`null` para limpiar el arreglo en un `PATCH`: [?] probar (el código ya sabe que un `PATCH` mezcla y que `null` limpia otros campos, `buildObjectPatch`). |
| 8.13 | **Un cliente con varios dispositivos** | Cada dispositivo registrado recibe su push (ya funciona así). Sin cambios. |

## 9. Cómo se activa (decisión de negocio de Fernando)

Mecanismo propuesto: interruptor `nearby.enabled` **por programa**, apagado por omisión, bloqueado hasta tener punto confirmado (sección 7). Es parte de `loyalty_programs.notifications`, así viaja con el programa y con `passLookChanged`-style refresh.

**Pregunta 1 — ¿Va incluido en Lealtad o se vende como add-on?**
Recomiendo **incluido** (sin add-on), apagado por omisión. Razones: no cuesta servidor ni terceros; no se puede medir, así que cobrarlo aparte invita a la pregunta "¿sirvió?" sin respuesta; y en iPhone es una sugerencia silenciosa. Hoy los add-ons (`loyaltyMultiProgram`, `loyaltyCardTypes`) controlan capacidad, no una función de pase. Si Fernando prefiere add-on, el patrón existe en `loyaltyAddonsOf`.

**Pregunta 2 — ¿Se enciende solo en tiendas existentes (Xalli)?**
Recomiendo **no**: lo enciende el negocio después de confirmar el punto. Primero piloto en Xalli con la tarjeta de Fernando, luego el resto.

**Pregunta 3 — ¿Texto configurable por programa o fijo?**
Recomiendo configurable con valor por omisión (sección 5): es el mismo editor y ya existe. Se presenta como "solo iPhone".

**Pregunta 4 — ¿Se ofrece la tarjeta de regalo?**
Recomiendo **no** por omisión y opcional (sección 4).

**Pregunta 5 — ¿Varias sucursales?**
Hoy una tienda = un local. Recomiendo **no** hacerlo ahora; decidir cuando aparezca una tienda con más de un local. Hasta 10 por pase.

**Pregunta 6 — ¿Limitar a clientes que no han venido en N días (anti-vecino)?**
Recomiendo dejarlo para una fase 2 y observar quejas primero; añade reemisiones programadas (8.3 c).

**Pregunta 7 — Revisión legal del texto de privacidad**
Recomiendo que Fernando o su asesor revisen el texto de la sección 10 antes de publicarlo.

## 10. Privacidad (México, LFPDPPP)

- **Con la función nativa, StoreHub no recibe la ubicación del cliente.** Lo que va en el pase son las coordenadas **del local**, no del cliente. El teléfono compara su propia posición con ellas y decide. [V que lo afirman PassKit, Loopy y PassNinja (ver 2.3); la documentación de Apple dice que la relevancia la calcula Wallet con el pase ya en el dispositivo]. [I] que nosotros no recibimos nada: no construimos ninguna ruta que reciba la posición y **no se debe añadir una**. Se confirma revisando que el servidor no registra ni guarda nada de ubicación del cliente.
- **Google** sí procesa la ubicación del cliente de Android, porque el cliente le da a Google Wallet ubicación precisa y siempre activa [V]. Eso es entre el cliente y Google; no pasa por StoreHub.
- **Ley**: la LFPDPPP vigente es la **nueva ley publicada el 20 de marzo de 2025** (entró en vigor el 21 de marzo de 2025; última reforma 14-11-2025) ([texto vigente, Cámara de Diputados](https://www.diputados.gob.mx/LeyesBiblio/pdf/LFPDPPP.pdf); [DOF](https://sidof.segob.gob.mx/notas/5752569)). **No revisé artículos concretos** ni tengo criterio legal sobre datos de geolocalización. [?] Esto no es asesoría legal.
- **¿Cambia el aviso de privacidad?** Como el negocio y StoreHub no obtienen la ubicación del cliente, **no hay un dato personal nuevo** que tratemos. [I] Aun así recomiendo una línea de transparencia donde el cliente se inscribe, **solo si el negocio enciende la función**, sin palabras de rastreo. Texto propuesto (a validar por un asesor):
  > "Si tienes activada la ubicación para Wallet, tu teléfono puede mostrarte esta tarjeta cuando estés cerca de nuestro local. Esa decisión la toma tu teléfono: nosotros no recibimos ni guardamos tu ubicación. Puedes desactivarlo en los ajustes de tu teléfono."
- **Lo que NO se debe escribir**: "te localizamos", "te rastreamos", "sabemos cuándo estás cerca", "te enviamos un aviso cuando pasas". Nada de eso es cierto con la función nativa.
- Mientras no exista una pantalla de inscripción con aviso propio (no la encontré, sección 3), el texto va en la descripción del programa y en la ayuda del panel.

## 11. Impacto en pases ya instalados y orden de despliegue

Cambiar `locations` exige **reemitir** cada pase (Apple lo dice: "se actualiza el pase"; en Google, un `PATCH` por objeto).

**Cuántas actualizaciones** (Xalli, ~320 tarjetas activas; las cifras de la nota de 2026-11-30 eran: 298 importadas, 6 reemitidas con 8 registros de iPhone, 0 Google):

- **Apple**: 1 push APNs por dispositivo registrado por tarjeta, y cada teléfono vuelve a pedir y firmar su pase. Con 1 a 2 dispositivos por tarjeta, serían unas **320–640 pushes y descargas**. Al ritmo actual de `refreshProgramCards` (10 por segundo por defecto) son del orden de **1 a 2 minutos**. [I, depende de cuántos dispositivos haya; consultar `apple_pass_registrations` antes]
- **Google**: **0** hoy en Xalli si sigue sin tarjetas de Android; si no, 1 `PATCH` por tarjeta de Android. [?] Hay que contar de nuevo.
- **No debe producir notificación visible**: `locations` y `relevantText` no son campos con `changeMessage`. [I] Pero la regla del repo existe porque un valor nuevo sí notificó en un iPhone real ("—", 2026-12-02): **se prueba en un iPhone real** que la reemisión con `locations` sale en silencio. Si notifica, no se enciende en producción.
- Una tarjeta ya reemitida al escanear no necesita nada especial: el `locations` correcto sale en el mismo pase.

**Orden**:

1. Código detrás de interruptor apagado (sin efecto en prod).
2. **Prueba en iPhone real** con un punto de prueba (sección 12) y con la iOS vigente: ¿aparece?, ¿en silencio?, ¿con el texto?, ¿qué pasa con un cupón vencido y con un pase `voided`?
3. Prueba en Android real: ¿llega la notificación de Google? (hay reportes de que no).
4. Staging con la tarjeta de prueba de Fernando.
5. Producción: encender primero para **un** programa piloto; reemisión por el trabajo existente; revisar `loyalty program refreshed` en logs.
6. Resto de tiendas cuando lo pidan.

## 12. Esfuerzo y pruebas

Estimación en días de trabajo de una persona, sin contar revisión ni despliegue: [I]

| Parte | Qué incluye | Días |
|---|---|---|
| Backend: datos y reglas | `contact.location` en el esquema Zod y la API de tienda; validación y rango México; regla de elegibilidad por tipo (función pura en `packages/schemas`); `nearby` en `notifications` con texto, variables y tope de 60 caracteres. | 1.5 |
| Backend: pases | `locations` + `maxDistance` opcional en `apple-pass.ts`; `merchantLocations` en `buildObjectPayload`/`buildObjectPatch`; `PassData` y `buildPassData`; exclusión de demo/redactadas/anuladas. | 1.5 |
| Backend: reemisión | Disparar `refreshProgram` al encender/apagar y al cambiar el punto (patrón `logo-events.ts`). | 0.5 |
| Configuración (web) | Sección en Lealtad: interruptor, "usar mi ubicación actual", campos editables, enlace "Ver en el mapa", confirmación, aviso de dirección cambiada, editor de texto (reutiliza el editor de avisos), vista previa iPhone. | 2 |
| Pruebas automáticas | Unitarias de elegibilidad por tipo, de demo, de texto y de payload Apple/Google; prueba de que ningún campo con `changeMessage` cambia; navegador (Docker Compose, imagen de producción) para la pantalla. | 1.5 |
| Pruebas con teléfono | iPhone real y Android real (ver abajo). | 0.5–1 |
| **Total** | | **~7.5–8** |

**Lo que se puede probar de verdad**:

- Que el pase `.pkpass` lleva `locations`/`relevantText` correctos (descomprimir y leer `pass.json`) y que el payload de Google lleva `merchantLocations`. Automático.
- La reemisión y que no cambian campos con `changeMessage`. Automático.
- **Lo demás solo en teléfono real** (el simulador de iOS no muestra relevancia, Apple lo dice [V]): ir con el iPhone a un punto de prueba; **se puede acercar la ubicación sin desplazarse** poniendo en el pase de prueba las coordenadas del lugar donde está la persona (ej. la oficina), no las del local. Qué se confirma: que aparece, con qué texto, en silencio, a qué distancia aproximada, qué pasa si se apaga "Sugerir en pantalla de bloqueo" y con un pase vencido o `voided`.
- **No automatizable**: que iOS o Google decidan mostrarlo en la vida real, el momento y la repetición. Es de caja negra.

## 13. Lo que no pude verificar

- Si Apple cambió la relevancia por ubicación en iOS 17/18/26/27 (la hipótesis de Fernando): no hay evidencia oficial; solo reportes de pases con fecha (iOS 18.1.1) y de iBeacons (iOS 26 beta), cuyos hilos no pude abrir.
- Radio exacto en Apple y Google (Apple: detalle interno; Google: no documentado). Las cifras de 100/150 m son de proveedores.
- Si los pases vencidos o `voided` dejan de sugerirse en pantalla de bloqueo.
- Valor por omisión de "Sugerir en pantalla de bloqueo" y cuándo iOS pide permiso a Wallet.
- Si Google acepta `merchantLocations: []`/`null` para limpiar, el límite diario de Nearby, y si las notificaciones llegan de verdad (hay reportes de que no; hilos de Google Issue Tracker pedían iniciar sesión).
- Cuántas tarjetas de Android y cuántos dispositivos Apple por tarjeta tiene Xalli hoy.
- Calidad de geocodificación para direcciones de México y términos de los servicios comerciales.
- Que Configuración sea accesible para una tienda solo con Lealtad.
- Criterio legal sobre geolocalización bajo la LFPDPPP vigente. Esto no sustituye a un asesor.
- Sitios de Apple del foro de desarrolladores (hilos 666620, 769909, 799367) estaban detrás de verificación del navegador: solo vi títulos y fragmentos de los resultados de búsqueda.
