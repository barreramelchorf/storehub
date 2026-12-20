# Identificadores de pase de Apple y Google por ambiente (y por tienda)

Estado: investigación, sin cambios de código ni de configuración. Fecha: 2026-12-19.
Rama: `docs/wallet-pass-ids`. Autor: Kiro 11.

Convención: **[V]** verificado en documentación oficial (con URL). **[T]** dicho por terceros
(proveedores comparables, foros de Apple, Stack Overflow). **[I]** inferencia mía. **[NV]** no pude verificar.

## 1. Respuesta corta

1. Wallet **no agrupa solo por `passTypeIdentifier`**. La documentación oficial dice que agrupa por
   `groupingIdentifier` + `passTypeIdentifier` + tipo de pase **[V]**, pero la observación nueva de Fernando (demo-cafe
   quedó sola cuando Xalli y Lealtad Demo recibieron `locations`) muestra que **la ubicación también cambia las pilas**.
   Apple no documenta ese comportamiento **[NV]**; es una inferencia hasta probarlo (sección 3).
2. Con el mismo `passTypeIdentifier`, Wallet trata las tarjetas de todas las tiendas (y de staging y prod) como
   pases "de la misma clase". Una tienda con `locations` puede quedar acoplada a otra en la sugerencia de la pantalla
   bloqueada **[I]**. Es lo que se vio: encabezado de una, texto de la otra.
3. **Urgente y barato:** un Pass Type ID propio para staging. No requiere código, solo portal de Apple y 3 a 4 valores
   en el stack `staging` de Pulumi. Ya estaba anotado en `TECH_DEBT.md` ("Issuer/cert separados para staging").
4. **Depende de vender a más tiendas:** un Pass Type ID por tienda es el único camino que separa tiendas de forma
   segura en Wallet **[T]**, pero cuesta 3 a 5 días de desarrollo, un certificado anual por tienda y tiene una
   **pregunta de licencia de Apple sin resolver** (sección 6). No hacerlo todavía.
5. Mitigar con `organizationName`, `logoText` o `groupingIdentifier` con un solo identificador **no está respaldado**
   por la documentación para `storeCard`.

## 2. Qué dicen las fuentes

### Agrupación

- **[V]** `groupingIdentifier`: "identificador que el sistema usa para agrupar boarding passes o event tickets. Wallet
  muestra como grupo los pases con el mismo `groupingIdentifier`, `passTypeIdentifier` y tipo".
  Aplica a boarding pass y event ticket. Introducido en iOS 6.
  https://developer.apple.com/documentation/walletpasses/pass (campo `groupingIdentifier`; JSON de la misma página:
  https://developer.apple.com/tutorials/data/documentation/walletpasses/pass.json)
- **[V]** `passTypeIdentifier` + `serialNumber` identifican de forma única un pase en todo PassKit. Dos pases del
  mismo tipo y mismo serial son el mismo pase. https://developer.apple.com/library/archive/documentation/UserExperience/Conceptual/PassKit_PG/Creating.html
- **[V]** Apple describe el identificador como "clase o categoría de pases" y dice que se usa un certificado distinto
  por cada identificador (mismo enlace).
- **[T]** Para `storeCard` (y `coupon`, `generic`) la única forma de que no se agrupen es usar otro Pass Type ID:
  https://stackoverflow.com/questions/64721946/how-to-not-stack-cards-together-in-apple-wallet y
  https://stackoverflow.com/questions/41177001/prevent-passbooks-group-together .
  Foro de Apple (hilo 130021, 2021) dice lo mismo y que `groupingIdentifier` es para tickets y boarding passes;
  hilo 766372 (2024): los grupos vienen de reutilizar el mismo Pass Type ID y se evitan con uno por pase.
  (Los hilos de foros de Apple no se pudieron abrir con mi herramienta; solo vi los resúmenes del buscador.)
- **[T]** PassKit (proveedor): con el mismo certificado, dos tarjetas de lealtad de marcas distintas "se apilan", y
  además puede mostrarse en la pantalla bloqueada el **icono equivocado**, porque el sistema puede reutilizar la imagen
  de otra campaña. https://help.passkit.com/en/articles/5447613-can-i-use-the-same-apple-certificate-for-multiple-brands
  Esto apoya que Wallet guarda parte de la presentación por Pass Type ID **[I]**.

### Relevancia (ubicación y fecha)

- **[V]** Wallet decide por sí mismo si un pase aparece en la pantalla bloqueada según `locations`/`relevantDate`
  y el estilo del pase. El radio exacto es un detalle de implementación y puede cambiar. La relevancia es pasiva,
  no es una notificación. Con varias `locations`, `relevantText` se toma de la ubicación que coincide.
  https://developer.apple.com/library/archive/documentation/UserExperience/Conceptual/PassKit_PG/Creating.html
  (sección "Relevance Information Displays Passes on the Lock Screen").
- **[V]** `organizationName` se muestra en la pantalla bloqueada cuando el pase es relevante (mismo enlace).
- **[V]** El usuario puede apagar por pase "Suggest on Lock Screen" (mostrar el pase según hora o lugar):
  https://support.apple.com/en-ca/guide/ipod-touch/iph46f49b562/ios (guía de usuario de Wallet).
- **[NV]** No encontré documentación oficial (HIG, PassKit, WWDC) que diga que Wallet **reordena o reagrupa pilas por
  relevancia**, ni qué cambió en iOS 17, 18 o 26 sobre agrupación. Lo que sí hay es el hecho observado.
  Un artículo de PassNinja dice que el sistema prioriza señales de relevancia y de actualización reciente
  (https://www.passninja.com/blogs/foundations/how-wallet-passes-are-surfaced-by-the-os), sin hablar de pilas **[T]**.

## 3. Qué vio Fernando y qué lo explica

Hechos (iPhone real):

| Momento | Pases | Pila |
|---|---|---|
| Antes | demo-cafe (staging), Xalli (prod), mismo Pass Type ID, ninguno con `locations` | Todos juntos |
| Después de activar "Cerca del local" en Xalli y Lealtad Demo, mismo punto | Xalli y Lealtad Demo con `locations`; demo-cafe sin | Xalli + Lealtad Demo juntas; demo-cafe sola |
| Además | Pantalla bloqueada | Encabezado de Lealtad Demo con el texto de Xalli; la sugerencia de staging no se quita |

Lectura:

- El primer estado coincide con "se agrupa por Pass Type ID" **[V parcial + T]**.
- El segundo estado **contradice** la hipótesis simple. Los tres pases tienen el mismo Pass Type ID y el mismo tipo,
  y demo-cafe salió del grupo. Algo más intervino. Candidatos **[I]**, no verificados:
  1. Wallet separa o promueve pases que son relevantes ahora (por ubicación) y los muestra juntos al frente.
  2. La pila es por adyacencia en el orden del usuario, y la relevancia cambió el orden; otro pase intermedio
     o un reorden manual también lo explicaría.
  3. Un reorden previo hecho por Fernando que no recordamos. (Hay que descartarlo.)
- Mezcla encabezado/texto: dos pases con el mismo Pass Type ID y el mismo punto compiten por la misma sugerencia.
  Wallet muestra una sola, y parte de lo que dibuja (encabezado, icono) se toma de un pase y parte del otro **[I]**.
  Es coherente con lo que reporta PassKit sobre iconos mezclados **[T]**. Con Pass Type IDs distintos no deberían
  compartir ese espacio **[I]**.
- "La sugerencia de staging no se quita": no encontré explicación oficial **[NV]**. Posibles causas: el pase de staging
  sigue siendo relevante mientras Fernando esté en el punto, o la sugerencia quedó atada al grupo. Se puede descartar
  apagando "Suggest on Lock Screen" en ese pase (guía de usuario, arriba).

### Pruebas que despejan la duda (las hace Fernando, sin tocar código)

Anotar el orden inicial de la pila antes de cada paso. Usar solo pases de prueba.

1. Sin salir de casa (fuera del punto): ¿demo-cafe vuelve a unirse a Xalli y Lealtad Demo? Si sí, la pila depende de la
   cercanía, no del identificador.
2. Reordenar a mano: arrastrar demo-cafe junto a Lealtad Demo. ¿Se unen? Si sí, es adyacencia en el orden.
3. Quitar `locations` a Lealtad Demo (apagar "Cerca del local" en staging) y esperar la actualización. ¿Los tres
   vuelven a la misma pila?
4. En Lealtad Demo, apagar "Suggest on Lock Screen". ¿Desaparece la sugerencia fantasma?
5. Prueba decisiva: con el Pass Type ID de staging separado (sección 5), instalar de nuevo la tarjeta de staging y
   repetir. Esperado **[I]**: pilas y sugerencias independientes.

## 4. Qué significa para un SaaS multi-tienda

- Hoy todas las tiendas de StoreHub usan un solo Pass Type ID. Un cliente final con tarjetas de dos negocios
  StoreHub verá sus tarjetas en la misma pila **[V parcial + T]**. Con `locations` en ambas y puntos cercanos
  (dos cafés en la misma calle), la sugerencia puede mezclarse **[I]**. Es justo el caso de Xalli y Lealtad Demo.
- Apilar es cosmético. Mezclar encabezado y texto de otra tienda es un fallo visible en una función que se vende
  ("Cerca del local").
- Comparables **[T]**:
  - PassKit: recomienda un certificado por programa o campaña para evitar apilado e iconos equivocados; reconoce que se
    puede usar uno solo si el problema no importa (enlace de PassKit arriba).
  - PassKit y Passcreator dicen que, según los términos de Apple, quien firma debe ser quien emite y canjea los pases.
    PassKit permite emitir con el certificado del proveedor si hay un contrato con el cliente y una leyenda en el reverso,
    con riesgo de revocación. Passcreator exige que cada cliente suba **su propio** certificado.
    https://www.passcreator.com/en/how-to-create-a-wallet-card-explained-simply
  - Foros de Apple muestran que otras plataformas multi-tienda tienen la misma duda (hilos 837365 "Geo with the same
    pass type id", 854155 "Multi-merchant loyalty passes", 857987). No pude leerlos **[NV]**.
  - Loopy y PassNinja: no encontré documentación pública sobre su modelo de certificados **[NV]**.

## 5. Opciones

Datos de Apple que aplican a todas:

- **[V]** Crear un Pass Type ID: Certificates, Identifiers & Profiles, Identifiers, "+", Pass Type IDs, descripción e
  identificador, Register. Luego Certificates, "+", Pass Type ID Certificate, elegir el identificador, subir un CSR,
  descargar el `.cer`. Rol requerido: Account Holder o Admin.
  https://developer.apple.com/help/account/capabilities/create-wallet-identifiers-and-certificates
- **[V]** Si el certificado vence, los pases instalados siguen funcionando, pero no se pueden firmar pases nuevos ni
  enviar actualizaciones. Si se revoca, los pases dejan de funcionar bien. Se puede pedir un certificado adicional.
  https://developer.apple.com/support/certificates
- **[T]** Vigencia de un año; renovar crea un certificado nuevo para el mismo Pass Type ID y los pases existentes siguen
  funcionando sin cambios: https://help.passkit.com/en/articles/4494780-renewing-a-certificate
- **[V]** El certificado de firma también se usa para las notificaciones de actualización (APNs) y el tema de APNs es el
  Pass Type ID: https://developer.apple.com/library/archive/documentation/UserExperience/Conceptual/PassKit_PG/Updating.html
  (`apns.ts` ya lo hace así).
- **[NV]** Tope de Pass Type IDs por cuenta: no lo encontré en la documentación de Apple. Un hilo de 2016 dice que
  no conoce un límite definido (https://developer.apple.com/forums/thread/70441). Para Merchant IDs de Apple Pay hay un tope
  citado de 100 **[T]**, pero es otro recurso.

| | A. Uno por **ambiente** (staging aparte) | B. Uno por **tienda** | C. Uno solo, con mitigaciones |
|---|---|---|---|
| Resuelve staging vs prod | Sí | Sí | No |
| Resuelve tienda vs tienda | No | Sí **[T]** | No: `organizationName`, `logoText` y `groupingIdentifier` no cambian la agrupación de `storeCard` según la documentación **[V]** |
| Código | Ninguno | 3 a 5 días (ver 7) | Ninguno |
| Portal de Apple | 1 Pass Type ID + 1 certificado | 1 y 1 por cada tienda, renovar cada año | Nada |
| Riesgo | Reinstalar tarjetas de staging | Alto: certificados por tienda en BD, vencimientos, migrar las ~15 tarjetas de Xalli, licencia | Se mantiene el problema |
| Cuándo | Ahora | Al vender a más tiendas, tras resolver la licencia | Solo si se acepta el problema |

### A. Un Pass Type ID por ambiente

Qué cambia en `staging` (Pulumi, `infra/applications/storehub/Pulumi.staging.yaml`; nada en prod):
`applePassTypeId` (nuevo, por ejemplo con sufijo `-staging`), `applePassCert`, `applePassKey` y
`applePassCertPassword` si la llave tiene contraseña. `appleTeamId` y `appleWwdrCert` no cambian (mismo equipo y mismo
WWDR). Como `index.ts` ya lee todo de la configuración, no hay código. La regla de AGENTS.md (no ramificar por nombre de
stack) se cumple porque es solo configuración.

Tarjetas de staging ya instaladas:
- **[V]** Un pase se identifica por Pass Type ID + serial y se actualiza reemplazando la versión con los mismos valores.
- **[I]** Una tarjeta firmada con otro Pass Type ID es otro pase. Las ya instaladas conservan el identificador viejo,
  siguen registradas con él y, como staging ya no tendría ese certificado, no recibirán pushes (APNs usa el tema del
  certificado). No se actualizarían, y en Wallet habría un duplicado si se vuelve a agregar la tarjeta.
  **Hay que borrarlas y reinstalarlas.** No lo probé **[NV]**: se prueba en staging sin riesgo.
- Cuidado en el servidor **[V del código]**: `loyalty-apple-ws.ts` ignora el parámetro `:passTypeId` y busca por serial.
  Un iPhone con una tarjeta vieja podría recibir un pase con otro identificador. No es grave en staging, pero hay que
  validarlo si se hace B.

### B. Un Pass Type ID por tienda

- Costo recurrente: un certificado por tienda, renovación anual **[T]**. Si uno vence, esa tienda no puede emitir ni
  actualizar tarjetas **[V]**. Hace falta un tablero de vencimientos y alertas.
- Almacenamiento: hoy son variables globales (`config.ts`, vía Pulumi). Por tienda tendría que ir en la base de datos,
  cifrado en reposo (el repo no tiene aún un mecanismo así para llaves privadas; hay que diseñarlo; AGENTS.md prohíbe
  secretos en el repo).
- APNs: una conexión con el certificado de cada tienda; `apns.ts` hoy abre una con el global.
- Cuenta de Apple: **[NV]** si todos los Pass Type IDs viven en la cuenta de Fernando, la licencia puede ser un
  problema (sección 6). Si cada tienda usa su propia cuenta de desarrollador (99 USD/año cada una), es una barrera de
  venta importante **[T]** (PassKit lo llama "barrera significativa para negocios pequeños").
- Migración de Xalli (~15 iPhones): según **[V]** el pase se identifica por Pass Type ID + serial, así que cambiarlo
  equivale a un pase nuevo **[I]**. Esperado: reemitir y pedir que reinstalen, y dejar el pase viejo con
  `voided: true` firmado con el certificado actual mientras siga vigente. No lo probé **[NV]**. Se puede probar en
  staging con un pase del Pass Type ID nuevo servido sobre un serial ya instalado.

### C. Un solo identificador y mitigaciones

- `groupingIdentifier`: **[V]** solo aplica a boarding pass y event ticket.
- `organizationName` y `logoText`: **[V]** cambian el texto mostrado, no la agrupación. El código ya los pone con el
  nombre de la tienda (`apple-pass.ts` líneas 104 y 114) y aun así se vio el encabezado equivocado.
- Mitigación real y sin documentación oficial **[I]**: no activar "Cerca del local" en tiendas que puedan estar a
  menos de ~1 km de otra con la misma opción, o aceptar el acople. No recomiendo basar el producto en eso.

## 6. Pregunta de licencia (necesita decisión de Fernando)

PassKit y Passcreator citan los términos de Apple: el Pass Type ID solo se usa para firmar **tus** pases, y quien firma
debe ser quien emite y canjea **[T]**. Un hilo de foros (126778) cita la cláusula "Pass Type ID Usage and Restrictions"
(solo para firmar "Your Pass" y para APNs con ese pase) **[T]**. No pude leer el contrato oficial
(PDF del Apple Developer Program License Agreement) **[NV]**. Hoy StoreHub firma con un solo identificador las tarjetas
de las tiendas de sus clientes. No sé si eso es aceptable; PassKit lo trata como posible con contrato y leyenda en el
reverso, y con riesgo de revocación. Antes de B, y antes de vender a muchas tiendas, conviene que Fernando lo confirme
con el contrato en la mano o con soporte de Apple Developer.

## 7. Qué hay en el código (solo lectura)

| Dato | Dónde | Hoy |
|---|---|---|
| `passTypeIdentifier`, `teamIdentifier` | `apps/api/src/lib/loyalty/apple-pass.ts:101-102` | De `getAppleConfig()`, global |
| `organizationName` | `apple-pass.ts:104` | Nombre de la tienda, o `APPLE_PASS_ORG_NAME` si falta |
| `logoText` | `apple-pass.ts:114` | Nombre de la tienda |
| `serialNumber` | `create-card.ts:20` (UUID) y `pass-builder.ts:150` | Único por tarjeta |
| `webServiceURL` | `apple-pass.ts:108`, base de `config.ts:getWebServiceBaseUrl()` | Distinto por ambiente (staging y prod ya no se cruzan) |
| `locations` y `relevantText` | `apple-pass.ts:128` | Sin `maxDistance`, radio por defecto |
| Cert, llave, WWDR, Pass Type ID | `config.ts:49-65`, variables `APPLE_*` | Globales por ambiente (Pulumi) |
| APNs | `apns.ts:33-52` | Una conexión HTTP/2 con el certificado global; tema = Pass Type ID |
| Web service | `routes/loyalty-apple-ws.ts` | Ignora `:passTypeId`; busca por serial |
| Otros consumidores | `warmup.ts`, `routes/loyalty-demo.ts`, `routes/loyalty-public.ts` | Usan `isAppleConfigured()`/`getAppleConfig()` |

Staging y prod ya tienen el mismo `applePassTypeId`, el mismo `appleTeamId` y el mismo `googleWalletIssuerId`
(`Pulumi.staging.yaml`, `Pulumi.prod.yaml`). Los certificados de `~/.certs/storehub-loyalty/` solo se listaron por
nombre: `.cer`, `.pem`, `.key`, `.p12`, `.certSigningRequest` y el WWDR G4. No se abrió ninguno.

Estimación de cambios:

- **A:** 0 de código. Portal + 4 valores en Pulumi staging + reinstalar 2 o 3 tarjetas de prueba. Unas 2 h con la
  verificación en un iPhone.
- **B** (estimación gruesa, sin diseño):
  - Esquema: columnas o tabla para Pass Type ID, certificado y llave cifrados por tienda, con fecha de vencimiento
    (0,5 a 1 día, más migración idempotente).
  - `config.ts` y `apple-pass.ts`: resolver la config por tienda con caché (0,5 día).
  - `apns.ts`: un cliente por certificado y agrupar los pushes por tienda (0,5 día).
  - `loyalty-apple-ws.ts`: validar que `:passTypeId` coincide con la tarjeta (0,5 día).
  - Panel de plataforma para subir y renovar certificados, y alerta de vencimiento (1 a 2 días).
  - Migración de Xalli y pruebas con Wallet real (1 día).
  - Total: 3 a 5 días más tiempo de Fernando en el portal por cada tienda.

## 8. Google Wallet (resumen)

- **[V]** Por defecto, Google **no** agrupa pases de un mismo enlace ni de un mismo emisor. Solo agrupa si los objetos
  comparten `groupingInfo.groupingId`. https://developers.google.com/wallet/retail/loyalty-cards/use-cases/grouped-passes
  Por eso no hay el problema de pilas de Apple. Que haya mezcla en el aviso "cerca" de Google entre tiendas: **[NV]**.
- **[V]** Para emitir se necesita una cuenta de emisor (issuer) en la consola de Google Pay y Wallet:
  https://developers.google.com/wallet/retail/loyalty-cards/getting-started/issuer-onboarding
- Hoy: ID de clase `<issuer>.program_<programId>` y objeto `<issuer>.card_<cardId>` (`google-pass.ts:31-36`). Los UUID
  son distintos en staging y prod, así que no chocan **[I]**. `issuerName` es el nombre de la tienda
  (`google-pass.ts:106`).
- Separar staging de prod (opcional, mismo orden que Apple): crear otro issuer en la consola, otra cuenta de servicio
  con permiso sobre ese issuer y cargar `googleWalletIssuerId` y `googleWalletSaJson` en el stack `staging`. Sin código.
  Alternativa más débil: prefijo de clase por ambiente, que sí requiere código **[I]**.
- Multi-tienda: no hace falta un emisor por tienda para evitar apilado. Si Google exige emisor propio por negocio para
  cumplir sus términos: **[NV]**.

## 9. Recomendación

1. **Ahora: A para Apple** (Pass Type ID y certificado de staging). Es lo que resuelve lo que Fernando ve en su iPhone
   entre staging y producción, sin código ni riesgo para Xalli. Se puede añadir un issuer de Google de staging después.
2. **No hacer B todavía.** Primero resolver la pregunta de licencia (sección 6) y decidir con cuántas tiendas se
   empieza. Mientras tanto, documentar el límite: dos tiendas StoreHub en la misma zona pueden acoplar su sugerencia.
3. **Mientras no se haga B:** probar con A cuántas veces ocurre la mezcla entre dos pases de producción cercanos, con
   los pasos de la sección 3. Si es frecuente, el producto "Cerca del local" tiene una limitación que conviene decirle
   a las tiendas.
4. C no se recomienda: no hay respaldo oficial.

## 10. Pasos de Fernando en el portal de Apple (para A, en orden)

Se hace con la cuenta de desarrollador actual (rol Account Holder o Admin), en https://developer.apple.com/account.

1. Abrir "Certificates, Identifiers & Profiles". En la barra lateral, "Identifiers". Pulsar "+" (arriba a la izquierda).
2. Elegir "Pass Type IDs" y "Continue".
3. Descripción, por ejemplo "StoreHub Staging". Identificador: el actual más un sufijo, por ejemplo
   `<identificador actual>-staging` (empieza con `pass.`). Continue, Register.
4. En la barra lateral, "Certificates". Pulsar "+". En "Services", elegir "Pass Type ID Certificate". Continue.
5. Elegir el Pass Type ID nuevo (no el de producción). Continue.
6. Preparar un CSR **nuevo** (otra llave privada, no la de producción). En Terminal:
   `openssl req -new -newkey rsa:2048 -nodes -keyout staging-pass.key -out staging-pass.csr -subj "/CN=StoreHub Staging Pass"`.
   Guardar el `.key` fuera del repo (por ejemplo `~/.certs/storehub-loyalty-staging/`, permisos 600).
7. Subir el `.csr` con "Choose File". Continue. Download: baja un `.cer`.
8. Convertir a PEM: `openssl x509 -inform DER -in pass.cer -out staging-pass.pem`.
9. Avisar al integrador. Él carga en el stack `staging` de Pulumi: el Pass Type ID, el `.pem` del certificado, la `.key` y,
   si la llave tiene contraseña, esa contraseña. El WWDR y el Team ID no cambian. No se aplica sin el visto bueno de Fernando.
10. Después del despliegue en staging: borrar de Wallet las tarjetas de staging viejas, volver a agregarlas y repetir las
    pruebas de la sección 3.
11. Poner un recordatorio anual 30 días antes del vencimiento del certificado nuevo (Apple suele enviar un correo).

Para el equipo, no para el portal: una **copia de seguridad** del `.key` y del `.cer` nuevos (la guía de Apple lo pide
**[V]**: https://developer.apple.com/library/archive/documentation/UserExperience/Conceptual/PassKit_PG/Updating.html).

## 11. Lo que no pude verificar

- Apple no documenta que la ubicación reagrupe o reordene las pilas; ni cómo cambió la agrupación en iOS 17, 18 o 26.
- Por qué la sugerencia mezcló encabezado y texto, y por qué la de staging no se quita.
- Las fuentes de foros de Apple (hilos 837365, 854155, 857987, 766372, 130021) no se abrieron; solo vi resúmenes del
  buscador. Conviene que Fernando los lea si tiene sesión.
- El texto del contrato de licencia de Apple (PDF, no se pudo extraer) sobre firmar pases de terceros.
- Tope de Pass Type IDs por cuenta.
- Qué pasa exactamente con una tarjeta instalada cuando se le sirve un pase con otro Pass Type ID.
- Modelo de certificados de Loopy y PassNinja.
- Nada se probó en un dispositivo ni en staging; no toqué código, configuración, Pulumi, certificados ni servidores.

## Lección aplicada: staging ya tiene su propio Pass Type ID (2026-12-19)
- Staging firma con `pass.top.barreramelchorf.storehub.stagin` (error de dedo en el portal; se dejó así: es interno). Producción sigue con `pass.top.barreramelchorf.storehub`.
- Las tarjetas de staging instaladas antes del cambio quedaron **huérfanas**: siguen visibles y su QR sirve, pero ya no reciben actualizaciones (Wallet rechaza un pase con otro `passTypeIdentifier`) y los avisos fallan con `DeviceTokenNotForTopic`. Se borraron sus 9 registros de dispositivo en staging; las personas las quitan a mano.
- **Paso obligatorio si algún día producción cambia de identificador (p. ej. uno por tienda):** ANTES de cambiar, mientras el canal viejo funciona, reemitir las tarjetas que se van a migrar con el certificado viejo (anuladas o con aviso de reinstalar), y solo después cambiar. Si se cambia primero, ya no se les puede hacer llegar nada.
- Pendiente de código: tratar `DeviceTokenNotForTopic` como token muerto en `apps/api/src/lib/loyalty/apns.ts` (hoy solo 410, `BadDeviceToken`, `Unregistered`).

## Decisión de Fernando (2026-12-19): un solo Pass Type ID en producción, sin identificador por tienda
- Producción sigue con un solo identificador para todas las tiendas (servicio tipo marca blanca, como los sistemas comparables que Fernando ha usado). No se construye la opción "un identificador por tienda".
- Comprobado en su iPhone: con identificadores separados por ambiente, la tarjeta de staging quedó en otra pila, los avisos llegan, y la sugerencia de ubicación de Xalli sale correcta.
- Riesgo aceptado: dos tiendas StoreHub cercanas podrían compartir pila y acoplar su sugerencia de ubicación en el teléfono de un cliente que tenga ambas.
