# HANDOFF — StoreHub (sesión previa)

Fecha de corte: 2026-11-30. Prod en **v0.42.0** (sellos visuales con ícono y colores, frente Sellos/Premios,
QR corto con código de miembro (migración 0028), panel de programa rediseñado). Antes: v0.41.0 (2026-11-29: variables de almacenamiento genéricas STORAGE_*,
Garage en docker-compose). Antes: v0.40.0 (2026-11-22: Node 22, logo solo del origen propio, clases de Google
solo se crean al agregar y se sincronizan al guardar/arrancar, escáner de webcam). Antes: v0.39.0
verificadas en la BD de prod). Rama: `main`. Lo que trae v0.39.0 sobre v0.38.0 está en la sección
"CAMBIOS EN STAGING POSTERIORES A v0.38.0" (ya en prod). Pendiente de probar en prod con un iPhone real:
"Desbloquear" (que el pass instalado vuelva a ser válido). Prod: 5 tarjetas, 1 programa, 1 tarjeta
de xalli con teléfono de 9 dígitos (la migración 0027 la dejó intacta).
**Últimas sesiones**: módulo de Lealtad (Apple + Google Wallet) completo, verificado en
staging y **PROMOVIDO A PROD en v0.38.0** (migración 0018–0024 aplicada, secretos Apple+
Google cargados en el stack prod). Apple y Google funcionando, múltiples programas, detector
de dispositivo, recuperación por email, campañas con notificaciones en ambas plataformas.
Los add-ons arrancan OFF: ningún tenant de prod tiene lealtad hasta activarla en `/platform`.
Operación del VPS (2026-11-22): acceso SSH solo con llave (`ssh contabo`, llave `~/.ssh/storehub_contabo`),
fail2ban activo, disco limpiado (6 %), respaldo manual previo al reinicio en `/root/backups` del VPS.
Datos (2026-11-29): STAGING ya corre en Postgres oficial 17.12 + Garage + Redis oficial (`storehub:dataBackend: v2`);
los Bitnami de staging están apagados con sus discos. PROD también en v2 desde 2026-11-29 12:55. Bitnami borrado en ambos ambientes (SEC-2 terminado).
Reinicio por kernel hecho el 2026-11-22. Node 22, logo seguro y arreglo de Google Wallet ya en prod (v0.40.0). Pendientes: firewall en el panel de Contabo, respaldos
automáticos de Postgres, imágenes bitnamilegacy (detalle en TECH_DEBT VPS-3, VPS-4, SEC-1, SEC-2).

Este documento resume TODO lo avanzado, las reglas aprendidas, y el estado del
proyecto, para retomar sin perder contexto. Para el arranque rápido ver
`.kiro/RELAY.md`.

---

## ESTADO AL 2026-12-01 (leer primero)

- **Estado 2026-12-04:**
  - **Prod:** v0.46.0, sin promover desde entonces.
  - **Staging / `main`, pendiente de promover:**
    - SEC-005 (verificación de la orden Point e idempotencia, migración 0032).
    - "Entregar tarjeta" (QR de un solo uso de 10 min para admin/gerente, migración 0033).
    - Cajeros con `loyalty.scan` (migración 0034).
    - Notas por comanda en el POS.
- **Cómo se trabaja con agentes:**
  - Kimi (otro agente) implementa los lotes de seguridad en el árbol de trabajo de `main`
    (`/Users/fernando/Code/storehub`), sin commit. Kiro revisa, verifica y despliega.
  - Las tareas de Kiro van en `git worktree` con su propia rama (p. ej. `../storehub-entregar`), y se integran a `main`
    con avance directo o rebase.
  - Siguiente migración libre: **0035**.
- **Tarea abierta (sesión nueva de Kiro): que Docker Compose sirva para pruebas de punta a punta.**
  - `docker-compose.yml` nunca se corrió completo. Docker Desktop ya está activo en la Mac.
  - Falta:
    - `POINT_MOCK=true` y una `PLATFORM_API_KEY` de desarrollo en `api` (agregarla a `.gitleaks.toml` como valor exacto).
    - `RUN_SEED=true` en `migrate`.
    - Comprobar los módulos nativos (`sharp`) con las carpetas montadas desde macOS: usar volúmenes anónimos para `node_modules`.
    - Comprobar Garage (`--single-node --default-bucket`, v2.5.0).
    - Lo que necesite `getWebServiceBaseUrl()` para enlaces locales.
  - Entregable:
    - Suite e2e reutilizable contra Compose (`apps/api/e2e/`, `pnpm e2e`): tienda de prueba aislada vía la API de
      plataforma; tiendas cruzadas; precios SEC-021; Point con el simulador; inscripción y recuperación; "Entregar
      tarjeta"; limpieza al final.
    - `docs/local-testing.md`.
  - Investigación para simular Apple, Google y Mercado Pago: `docs/research/integration-testing.md` (sin commit, en el
    árbol de `main`). Orden recomendado: URLs de proveedores configurables, servidor falso de Mercado Pago, Google, APNs.

- **Prod v0.46.0 (2026-12-03) — seguridad.** Hecho por otro agente, revisado y desplegado por este. Registro completo en `SECURITY.md`.
  - SEC-003: aislamiento por tienda.
  - SEC-021: precios y extras calculados en el servidor; extras repetibles ×N.
  - SEC-001: `/api/public/info` sin credenciales.
  - SEC-011: modificadores por tienda.
  - SEC-007: `PLATFORM_API_KEY` en el Secret.
  - SEC-004 y SEC-006: checkout en línea contenido; el webhook responde 200.
  - Point sigue operando (SEC-005, riesgo aceptado).
- Respaldo previo: `~/storehub-backups/20261203-0027-prod-pre-v0.46.0/` (también en el VPS).
- **Pendiente del dueño:** rotar el token de Point de Xalli (ya se puede: prod no lo expone) y las credenciales de SEC-002.
- Pendiente: el workflow Security (Gitleaks) falla por 7 falsos positivos (llaves de desarrollo y datos de prueba); se le pidió
  una lista de permitidos al otro agente.

- **Prod v0.45.0 (2026-12-02)**: migración 0031 (`birth_year_unknown`), recuperación que pide datos faltantes (celular,
  fecha completa) antes de entregar el pase, importador `apps/api/src/scripts/import-loyalty-cards.ts`.
- **Migración WonCards hecha en prod (2026-12-02 14:41):**
  - 298 tarjetas importadas en xalli / "Xalli bebida" (390 puntos), cada una con un movimiento
    `adjust` "Migración WonCards".
  - Todas sin celular; 75 con cumpleaños sin año (año 2000).
  - 2 omitidas (trabajadores, conservan 4 puntos).
  - Respaldo previo: `~/storehub-backups/20261202-1441-prod-pre-import-woncards/` (también en el VPS).
  - El CSV vive solo en `~/Documents/woncards_migracion/` (nunca en el repo ni en los pods).
  - Entrega self-service: el cliente se registra con su correo → recibe el enlace → completa los datos →
    agrega la tarjeta.
- Pendiente antes del aviso masivo en WonCards:
  - Remitente "Xalli" y versión en texto plano de los correos (código).
  - Registro DMARC en Hostinger (lo hace el dueño).

- **Incidente 2026-12-02 (datos de clientes en el repo):**
  - Exportaciones de WonCards (`woncards_*.json/csv/xlsx`) se colaron en `fbed291` y `228c112` por un `git add -A`
    del agente.
  - Se reescribió el historial desde `fbed291` (force push de `main` y del tag v0.44.1; la corrida del tag se
    canceló).
  - **El repo ahora es privado.** Las imágenes de ghcr.io quedaron privadas; el cluster las baja con `ghcr-secret`
    (comprobado en prod y staging).
  - **Ticket abierto en GitHub Support (2026-12-02)** para purgar `fbed291` (registrado por el bot) y `228c112`
    (agregado como respuesta al mismo ticket). Revisarlo en support.github.com/tickets.
    - Al cerrarse, comprobar con sesión que las URLs `/commit/<sha>` ya no abren y borrar el bundle de respaldo.
    - Dejar el repo privado.
  - Respaldo previo a la reescritura (contiene los datos): `~/storehub-backups/repo-pre-rewrite-20261202-1343.bundle`,
    borrarlo al confirmar.
  - **Regla:** nunca `git add -A`; agregar archivos por nombre. `.gitignore` ignora `woncards*`, `*.xlsx` y CSV en la
    raíz.

- **Prod v0.44.0** (2026-12-02, tag sobre `454754c`). Respaldo previo en `~/storehub-backups/20261202-1214-prod-pre-v0.44.0/`
  (también en el VPS). Incluye:
  - Notificaciones con el nombre del negocio.
  - Sello pendiente como icono y logo de respaldo (Apple y Google).
  - Arreglo del foco del formulario.
  - Sección Notificaciones (migración 0029).
  - Imágenes de Google con nombre por contenido.
  - Limpieza de imágenes sin uso; se quitó la ruta vieja de sellos.
- Verificado en prod:
  - Durante el rollout convivieron 1 pod v0.44.0 con 2 v0.43.0, y la clase de Google quedó con el logo
    `loyalty-assets/...` y en `approved`, sin errores.
  - 7 tarjetas re-emitidas (9 iPhone).
  - Las sincronizaciones exitosas no aparecen en los registros: prod usa `LOG_LEVEL=warn`.
  - La HPA del API subió a 6 por el CPU de arranque de `tsx` (TECH_DEBT "Pre-compilar TypeScript del API").

- **Prod v0.43.0** (2026-12-01): tira de Apple 375x144 pt. Respaldo previo en `~/storehub-backups/20261201-2341-prod-pre-v0.43.0/`. 7 tarjetas re-emitidas.
- **Staging (sin promover):** notificaciones de iPhone con `organizationName` = nombre del negocio y, sin logo,
  `icon.png` dibujado con el icono de sellos (`buildPassIconSvg`, `renderAppleIcons`). La subida de logo (B5)
  sigue pendiente y, cuando exista, el logo reemplaza este icono.
  Sin logo, `logo.png` también es el sello pendiente (transparente): iOS usa el logo en la notificación, así que
  con el PNG transparente salía un cuadro negro. Confirmado por el usuario en su iPhone (2026-12-02).
- **Staging también arregla un bug que ya está en prod desde v0.42.0:** el formulario de programa perdía el foco en
  cada tecla (`Field` definido dentro de `ProgramForm`). Probado en staging con Chrome. Siguiente tag: v0.44.0.
- Google: sin logo, `programLogo` = sello pendiente. Las imágenes de Google (logo de respaldo y sellos)
  ahora son archivos con nombre por contenido en Garage (`wallet-assets.ts`, TECH_DEBT "imágenes de Google con
  nombre por contenido"): no dependen de qué pod atienda durante un despliegue. Ya no hace falta sincronizar a mano.
- Programa → sección **Notificaciones** (migración 0029 `loyalty_programs.notifications`). Compra y premio funcionan
  con texto editable. Cumpleaños y última visita se guardan pero **no se envían** (TECH_DEBT "avisos programados").
- Prod: **v0.42.0**. Staging: prod + sellos más grandes y tira de Apple a 375x144 pt (los iPhone actuales recortaban
  los lados de la de 375x123; `STAMP_LAYOUT_VERSION = 3`). Ver TECH_DEBT "Lealtad — contador de sellos".
- PENDIENTE INMEDIATO: el usuario revisa su tarjeta en staging; si la aprueba ("promueve a prod"): tag `v0.43.0`
  sobre el último commit de código con CI verde, verificar pods/salud/pase real y re-emitir las 6 tarjetas de Xalli (`refreshProgramCards` por
  programa, ver TECH_DEBT "Lealtad — contador de sellos"). Sin migraciones nuevas.
- Otros pendientes: contacto real en el flyer (`~/Desktop/flyer-lealtad/flyer-lealtad.html`, marcadores TU NÚMERO /
  TU CORREO); motor de campañas programadas (cumpleaños, que el flyer anuncia como "MUY PRONTO"); carga de logo
  (B5); respaldos automáticos de Postgres (VPS-4); firewall de Contabo (VPS-3); Redis para límites (ARCH-3).
- Cómo desplegar: `.kiro/steering/project-context.md` ("How deploys work"). Prod solo con "promueve a prod".

## ⚠️ REGLAS DE ORO (respetar siempre)

1. **NUNCA promover a prod sin que el usuario lo indique explícitamente.** Staging
   es automático (push a main). Prod SOLO cuando el usuario diga "promueve a prod"
   → ahí se crea el tag `vX.Y.Z`. Esta regla se rompió una vez y el usuario lo
   remarcó con fuerza.
2. **Consultar diseño de UI antes de implementar** cuando hay tradeoffs (espacio,
   protagonismo), sobre todo en POS móvil. Proponer opciones, no decidir solo.
   Esto también se señaló tras implementar una barra de caja sin consultar.
3. **Investigar antes de afirmar.** No adivinar causas de bugs. Leer logs/código/
   fuente real. El usuario valora el research (ej. se confirmó el bug de Safari
   leyendo el código de busboy, y el modelo de impresión leyendo docs de MP/Square).
4. **Verificar build antes de push**: `npx tsc --noEmit -p apps/api/tsconfig.json`
   y `pnpm --filter @storehub/web build`. Ahora además `pnpm --filter @storehub/api test`
   y `pnpm --filter @storehub/web test`.
5. **Nunca branchear por nombre de stack en infra** (`pulumi.getStack() === "prod"`).
   Usar config values del YAML con default en código. (Documentado en steering.)
6. **Migraciones**: nunca cambios manuales a DB. Tabla nueva = sin backfill salvo
   que se requiera preservar histórico (ej. split payments sí necesita backfill).
   Columnas nuevas en tablas existentes = nullable.
7. **Permisos**: `cajero`/`cajero_almacenista` solo ven/actúan sobre lo suyo;
   `users.manage` (admin/gerente) ve todo. Enforced en backend, no solo UI.
8. **Flujo de git con el git-ops del CI**: el CI commitea `chore(deploy): ... [skip ci]`
   a main tras cada deploy. Por eso, antes de push local: `git stash` (si hay
   artefactos como tsconfig.tsbuildinfo) → `git pull --rebase origin main` →
   `git stash pop` → `git push`.

---

## Arquitectura (resumen, ver .kiro/steering/project-context.md)
- Monorepo pnpm + Turborepo. `apps/web` (Next 14), `apps/api` (Fastify), `packages/db`
  (Drizzle + Postgres), `packages/schemas` (Zod), `packages/types`.
- Infra: Pulumi TS en `infra/applications/storehub/`. k3s de un solo nodo (datos de acceso en notas privadas, no en el repo).
- CI: `.github/workflows/build.yml`. Push a main → test + build + deploy staging.
  Tag `v*` → test + re-tag images + deploy prod. **El job `test` ahora bloquea
  ambos deploys si falla.**
- Deploy: `kubectl` contexts, namespaces `storehub-prod`/`storehub-staging` (+ `-data-`).

### Credenciales / acceso (de steering)
- Staging admin: usuario `admin` (tenant demo-cafe); la contraseña no se guarda en el repo.
- Staging API pod: `kubectl exec -n storehub-staging deploy/api-e3d2e698 -- ...`
  (OJO: el nombre del deploy cambia con cada versión; usar `kubectl get deploy -n ...`)
- Para queries a DB desde un pod:
  `node -e "const p=require('/app/node_modules/.pnpm/postgres@3.4.5/node_modules/postgres');const sql=p(process.env.DATABASE_URL);sql\`...\`.then(r=>{console.log(JSON.stringify(r));process.exit(0)})"`

---

## LO QUE SE COMPLETÓ Y ESTÁ EN PROD (hasta v0.36.0)

- **Analytics ventas por categoría** (revenue por categoría, top/bottom productos,
  inventario por categoría) — en vista por periodo Y anual.
- **Notas en ventas** (POS botón 📝, indicador + filtro en Ventas).
- **Campañas de ofertas** (NxM + % descuento), asignables a productos/categorías,
  por día de semana, prioridad. Sección propia 🎁. Cálculo autoritativo en backend.
- **Fixes varios**: POS carrito compacto en pantallas medianas, modal inventario
  scrolleable + modificadores colapsables, documentos con MD5 cache-busting +
  servidos vía API (no MinIO directo) + borrado de huérfanos en MinIO al eliminar.
- **Imágenes**: servidas vía `/api/public/storage/*` (migración 0014 convirtió URLs
  absolutas a relativas), reemplazo en vez de append, fix rotación iPhone (.rotate),
  fix Safari iCloud 0-byte (arrayBuffer antes de subir), fix Safari multipart
  (FormData filename + isPartAFile en el server).
- **Token móvil**: access token 15m→1h, sameSite lax, refresh en visibilitychange.
- **Semana en analytics**: configurable (lunes default) vía config.weekStart.
- **POS**: confirmaciones al cerrar/vaciar comanda, selector "cajero en turno"
  (admin/gerente, onBehalfOfUserId), imprimir cuenta antes del pago, reimprimir
  ticket de venta pasada, feedback "enviado a la terminal".
- **Simulador MP Point** para staging (`POINT_MOCK=true` solo staging) con controles
  manuales "cliente pagó/canceló".
- **Editar ventas pasadas** (admin/gerente): propina, método de pago, cajero, fecha.
  `PATCH /api/admin/sales/:id`, recalcula total, audit log. (v0.35.0)
- **Apertura/cierre de caja fase 1** (v0.36.0): ver abajo.
- **Seguridad**: cajeros solo ven sus ventas; sección Caja y usuarios restringidas.
- **UX**: todos los `confirm()` nativos → componente `ConfirmDialog` estilizado.
- **Infra**: config-driven flags (pointMock/runSeed/useWildcardTls/logLevel),
  HPA per-servicio (api + web), eliminadas replicas muertas, git-ops de versión en CI,
  health probe del web en `/api/health` (fix deploys lentos).
- **Tests en CI**: job `test` (vitest api + web) que bloquea build/promote-prod.

## Lealtad (Apple/Google Wallet) — EN PROD (v0.38.0, nov-2026), add-ons OFF por default
- Spec completo: `.kiro/specs/loyalty-wallet.md`. Costo real: ~$99 USD/año (Apple Developer);
  Google gratis. NO confundir con Apple Pay/tokenización (eso es lo caro, no aplica a passes).
- **Add-on COMERCIAL**: se activa desde `/platform` (editar tenant → "Add-on: Lealtad"),
  NO es toggle del tenant. `PUT /api/platform/tenants/:id` con `loyaltyEnabled` → merge en
  `config.modules.loyalty`. El cliente no puede auto-activárselo (solo `x-platform-key`).
- **Módulo independiente del POS**: no depende de `sales`. Un tenant puede tener solo lealtad.
- **DB** (migraciones 0018–0024): `loyalty_programs` (ahora N por tenant), `loyalty_cards`,
  `loyalty_transactions`, `apple_pass_registrations`, `loyalty_campaigns`,
  `loyalty_recovery_tokens`. Columnas extra en cards: `pass_updated_at`, `current_offer`,
  `birth_date`. En programs: `welcome_points`. Permisos `loyalty.scan`/`loyalty.manage`.
- **DOS add-ons comerciales** (ambos default OFF, activados en `/platform` → editar tenant):
  1. `config.modules.loyalty` → módulo base (un programa).
  2. `config.modules.loyaltyMultiProgram` → permite >1 programa. DEPENDE de `loyalty`
     (no activable sin él; apagar loyalty lo apaga). Sin este add-on, el backend rechaza
     crear un 2º programa (409) y la UI oculta "+ Nuevo programa" + muestra banner de upsell.
  `PUT /api/platform/tenants/:id` maneja `loyaltyEnabled` y `multiProgramEnabled` (merge en
  config.modules, dependencia forzada en backend). El cliente NO puede auto-activarlos.
- **Código API**: `apps/api/src/lib/loyalty/*` (config, apple-pass passkit-generator 3.7.0,
  google-pass jose, apns http2 nativo, push-dispatcher, pass-builder, scan-logic) +
  `routes/loyalty-public.ts` (enrollment + recuperación + descargas + listado programas),
  `loyalty-apple-ws.ts` (web service Apple, contrato fijo), `loyalty-admin.ts`
  (programs CRUD + alias singular compat / cards + filtro ?program / scan/redeem/adjust / campaigns).
- **Web**: público `/t/:slug/loyalty?program=:id` (enrollment por programa) +
  `/loyalty/recover/:token` + `/loyalty-qr?program=:id` (cartel QR imprimible, lib qrcode);
  admin `/t/:slug/admin/loyalty` (tabs: Escáner (lib/qr-engine.ts, sin html5-qrcode) / Tarjetas [filtro+badge por
  programa] / Campañas [selector de programa] / Programas [lista CRUD + link QR por programa]).
- **Múltiples programas (Opción A)**: un QR/link por programa (`?program=:id`). Un correo por
  PROGRAMA (no por tenant). Enrollment sin `?program`: usa el único activo si hay 1, si hay
  varios pide especificar. Campañas y tarjetas son por programa.
- **Puntos de bienvenida**: `welcomePoints` por programa (default 1), otorgados al registrarse
  como transacción `earn` auditable. 0 = tarjeta empieza vacía.
- **Opción A (sin worker)**: push inline en el proceso del API. Escaneo = inmediato;
  campañas = loop con rate limit (`loyaltyPushRateMax/Ms`) + progreso en DB. Diseñado para
  migrar a worker sin reescritura (interfaz `PushDispatcher` + función pura `sendCardUpdate`).
- **Branding Opción C**: hereda del tenant (primary/secondary/logo) con override por programa.
- **Recuperación**: correo obligatorio; re-registro con mismo correo (mismo programa) → link
  de un solo uso (30 min) al correo, NO duplica. Captura `birth_date` (opcional, analítica).
- **⚠️ Notificaciones Apple (aprendido a la mala en staging)**: Apple notifica SOLO si cambia
  el VALOR de un campo con `changeMessage`. El `lastUpdated` tag del web service DEBE avanzar
  en cualquier cambio → por eso existe `pass_updated_at` (no usar `last_scan_at`). La oferta
  de campaña se persiste en `current_offer` (si no, el pull del device regenera "unchanged").
  Push solo funciona en APNs PRODUCCIÓN (HTTPS). Notificación llega "quietly" (sin sonido).
- **Verificado en staging por el usuario**: instalación del pass en iPhone (Apple) y Android
  (Google), escaneo con actualización instantánea, notificaciones (escaneo y campaña) en
  ambas plataformas. Detector de dispositivo muestra solo el botón que aplica.
- **Secrets**: Apple Y Google cargados en Pulumi **staging** (applePassCert/Key/appleWwdrCert
  PEM + applePassTypeId=`pass.top.barreramelchorf.storehub`, appleTeamId=`RAP2536SR4`,
  googleWalletIssuerId=`3388000000023220447`, googleWalletSaJson,
  loyaltyWebServiceUrl=`https://storehub-staging.barreramelchorf.top`). Inyectados vía
  `kubernetes/index.ts` (secret + configmap). Llave Apple NO cifrada (PKCS#8).
- **✅ PROMOVIDO A PROD (v0.38.0, 2026-11-08)**:
  1. Secretos Apple + Google cargados en el stack `prod` (copiados de staging vía pipe
     `pulumi config get --secret | set --secret`, verificados idénticos). `loyaltyWebServiceUrl`
     prod = `https://storehub.barreramelchorf.top` (agnóstico al tenant, whitelabel).
  2. Issuer de Google CONFIRMADO en producción (clase APPROVED en la consola).
  3. Migración 0018–0024 aplicada en DB prod. Pods prod corriendo. Sitios prod responden 200.
  4. Add-ons arrancan OFF → activar lealtad por tenant desde `/platform` (editar tenant).
  - ⚠️ Pendientes documentados en TECH_DEBT: migrar a dominio dedicado (storehub.top) e
    Issuer/cert separados para staging (hoy staging comparte los de prod).
- **📦 CAMBIOS EN STAGING POSTERIORES A v0.38.0 (NO están en prod; se promueven juntos con el
  siguiente tag)**. Migraciones nuevas: 0025 (max_scans_per_day), 0026 (voided), 0027 (normaliza
  teléfonos). Funcionalidad: borrar → "Anular" (soft-delete) y "Bloquear/Desbloquear" cliente;
  `maxScansPerDay` configurable; puntos por teléfono (celular obligatorio, 10 dígitos MX,
  `GET /cards/by-phone`, `via:'phone'` auditado); duplicado por teléfono; reactivar usuarios +
  protección de auto-desactivación (solo `users.manage`/admin); preview Apple+Google en el form
  de programa; recuperación rápida desde el registro, enlace que se gasta con POST/botón,
  cooldown 5 min / 3 por hora, `error.tsx`; validación del formulario (required + botón
  deshabilitado). Detalle y decisiones en `TECH_DEBT.md` (B1–B7).
  - Antes de promover: (1) en prod hay 5 tarjetas (xalli); 1 tiene solo 9 dígitos, la migración
    0027 la deja intacta (hay que corregirla a mano si se quiere que sea buscable); (2) probar en
    un iPhone que Desbloquear reactive el pase (no verificado en dispositivo); (3) no probar
    durante un deploy.
  - Bug corregido en este lote (solo staging): el escaneo daba 500 por un `Date` en SQL crudo;
    ver "Lección" en TECH_DEBT. Prod (v0.38.0) nunca lo tuvo.
  - Pendientes abiertos: B4 webcam (arreglada en staging; falta probar con la UGREEN real y promover), B5 logo/favicon, B7 cerrado en staging (IP real + límites por IP; ver TECH_DEBT B7), date
    picker de nacimiento, campañas programadas (cumpleaños) con CronJobs + purga de anuladas.
- **Notificaciones Google**: AddMessage `TEXT_AND_NOTIFY` (PATCH normal NO notifica), máx
  3/24h → degrada a `TEXT`. Logo obligatorio en la clase (fallback a default-logo.png absoluto).
- **Fase 2 restante**: tiers (premios por escalón en un programa), integración POS (sumar
  al cobrar), segmentación de campañas, expiración de puntos. Date picker de birth_date
  (ver TECH_DEBT). Ver spec para detalles.

## Apertura/Cierre de Caja — FASE 1 (en prod v0.36.0, APAGADO por default)
- Spec completo: `.kiro/specs/cash-sessions.md`.
- Config `modules.cashSessions` (toggle "Apertura y cierre de caja"). Default off.
- Tabla `cash_sessions` (migración 0016) + `cash_session_id` nullable en `sales`.
- Permiso **`cash.view`** (migración 0017) para admin/gerente → gatea la sección Caja.
- Abrir/cerrar = `sales.create` (cajero). Reabrir = `cash.view` (admin/gerente).
- Reglas: 1 sesión abierta a la vez, 1 apertura/día, cierre a ciegas (blind),
  `expectedCash = fondo + ventas efectivo`, flag `lateClose` para cierres de días
  previos. Reapertura para cierres accidentales.
- POS: chip compacto "🧰 Caja" cuando abierta (no roba espacio) / banner ámbar
  cuando cerrada. Modales de apertura (float prellenado del cierre anterior) y
  cierre (blind + reporte). Gate de cobro si módulo activo y sin caja abierta.
- Sección "Caja" (historial con badge de cierre tardío + botón reabrir).

---

## TRABAJO PENDIENTE / EN PAUSA

### feature/split-payments (rama, EN PAUSA, no en prod)
- Pagos divididos (ej. $60 efectivo + $40 tarjeta). Fase 1 = manual.
- **Ya hecho en la rama**: tabla `sale_payments` + migración con backfill (una fila
  por venta existente = método+total, para que el cierre mensual cuadre),
  `saleSchema` acepta `payments[]`, sale creation valida suma==total, todos los
  paths de venta pueblan sale_payments.
- **Pendiente**: analytics `salesByPayment` desde sale_payments, UI de split en POS,
  desglose en detalle de venta, verificar en staging.
- ⚠️ **CONFLICTO DE MIGRACIÓN**: la rama usa `0016_add_sale_payments.sql` pero main
  ya tiene `0016_add_cash_sessions.sql`. Al retomar/mergear: renumerar la de la rama
  a `0018` (0017 ya es cash.view) y resolver el journal manualmente.
- Fase 2 futura: integración con terminal Point.

### Fase 2 Cash Sessions (documentada en spec)
- Movimientos intermedios de efectivo (paid-in/paid-out, retiros a caja fuerte).
- Retiros de gerentes con trazabilidad (alimenta el float sugerido).
- Multiturno (varias sesiones/día).

### Comandas compartidas en Redis (idea, documentada, NO empezada)
- Caso de uso: cajeros toman orden en su cel, pero la "computadora principal" del
  mostrador necesita ver/agregar a las comandas de otros cajeros cuando el cajero
  está ocupado. Hoy el carrito vive en localStorage (por dispositivo).
- Propuesta: comandas en Redis por tenant + rol/permiso nuevo tipo "caja principal"
  (permiso `sales.shared_comandas` o similar) para ver/editar comandas de todos.
  Riesgos: conflictos de edición concurrente, durabilidad de Redis, tiempo real
  (polling vs SSE). Memoria no es problema (volumen bajo). Dividir en fases.

### Otros (TECH_DEBT.md)
- Variantes de producto (distinto a modificadores) — spec en TECH_DEBT.
- Linting en CI (tests ya corren).
- Pre-compilar TS del API con esbuild (bajar CPU).
- Vault para secretos, wildcard cert, APM/Sentry, favicon por tenant, i18n, etc.

---

## NOTAS TÉCNICAS ÚTILES
- El helper `api()` (apps/web/src/lib/api.ts) solo manda `Content-Type: application/json`
  si hay body (fix del bug "Body cannot be empty"). POST sin body está OK.
- Timezone de negocio: `BUSINESS_TIMEZONE` (America/Mexico_City). businessDate =
  `toLocaleDateString('en-CA', { timeZone })`.
- Tests: patrón = funciones puras que replican la lógica (sin DB). `ConfirmDialog`
  y `api()` sí tienen test real. Caja tiene tests de la math de reconciliación.
- Roles en DB (español): administrador, gerente, cajero, almacenista, cajero_almacenista.
