# Pruebas locales con Docker Compose

Levanta StoreHub completo en tu Mac (Postgres 17, Redis, Garage, migraciones, API y web) y corre una suite
de pruebas de punta a punta contra él. No toca staging ni prod.

## Levantar

```bash
docker compose up --build -d      # la primera vez tarda unos minutos
docker compose ps -a              # migrate debe quedar en "Exited (0)"; los demás, Up
curl localhost:3001/health        # {"status":"ok","db":"connected"}
```

- API: http://localhost:3001 · Web: http://localhost:3000 · Postgres: localhost:5432 (usuario, clave y base `storehub`)
  · Garage S3: localhost:9000.
- `migrate` aplica todas las migraciones y, con `RUN_SEED=true`, crea la tienda `demo-cafe`
  (`admin@demo-cafe.com`; la clave está en `packages/db/src/seed.ts`). El seed es idempotente. Ese usuario nace con el cambio de contraseña pendiente y la API lo exige (SE-3): para usarlo en pruebas, cambia la clave desde el panel o ejecuta `update users set must_change_password = false where email = 'admin@demo-cafe.com'`.
- La API corre con `POINT_MOCK=true` (simulador de Point) y `PLATFORM_API_KEY=dev-platform-key-not-a-secret`
  (valor falso, permitido en `.gitleaks.toml`).
- `api` y `web` montan el código de tu Mac y recargan solos al guardar. `node_modules` va en volúmenes
  anónimos, así que los módulos nativos (`sharp`) son los de Linux del contenedor, no los de macOS.

## Reiniciar

| Quieres | Comando |
|---|---|
| Reiniciar la API (borra el estado del simulador de Point) | `docker compose restart api` |
| Reconstruir tras cambiar `package.json` o un Dockerfile | `docker compose up --build -d` |
| Aplicar una migración nueva | `docker compose run --rm migrate` |
| Empezar de cero (borra la base, Redis y Garage) | `docker compose down -v && docker compose up --build -d` |
| Apagar sin borrar datos | `docker compose down` |
| Ver logs | `docker compose logs -f api` |

Si cambias dependencias, usa `down -v` o `up --build -V` para que los volúmenes anónimos de `node_modules`
se vuelvan a crear.

## Correr la suite e2e

```bash
pnpm e2e
```

Los archivos están en `apps/api/e2e/*.e2e.test.ts`, con su propia config (`apps/api/vitest.e2e.config.ts`).
`pnpm --filter @storehub/api test` no los corre.

Qué hace:

1. **Arranque** (`global-setup.ts`): borra tiendas `e2e-*` que hayan quedado de una corrida rota, y crea dos tiendas
   aisladas con la API de plataforma. Cada una tiene un admin, un cajero, una categoría, dos productos y un extra
   (`+5`), con lealtad activada.
2. **Pruebas**:
   - `smoke`: API, web, simulador de Point activo, y subida de imagen (sharp → Garage → URL pública).
   - `tenants`: un token de otra tienda recibe 403; no se cruzan productos ni extras.
   - `pricing` (SEC-021): precio alterado sin permiso, mensajes en español, extras ×2, stock.
   - `point`: venta normal, misma orden dos veces (y en paralelo), cobro de menos, cobro de más (va a propina),
     cancelada, en proceso (409), orden inventada, y mismo total por efectivo, tarjeta y Point con y sin propina.
   - `loyalty`: inscripción, duplicado, recuperación con celular y fecha faltantes, y «Entregar tarjeta»
     (admin sí, cajero 403, un solo uso, vence a los 10 minutos, reemplazo, tarjeta bloqueada).
3. **Limpieza**: quita las imágenes subidas, borra las ventas y las tiendas de prueba, y falla si queda alguna.

Se puede correr las veces que quieras, sin reiniciar nada. Para ver una sola parte:
`pnpm --filter @storehub/api exec vitest run --config vitest.e2e.config.ts e2e/point.e2e.test.ts`.

Seguridad de la suite: se niega a correr si la API o la base no están en `localhost`, porque la limpieza borra filas
directo en Postgres. Los clientes de prueba usan correos `@loyalty-test.invalid`.

Variables opcionales: `E2E_API_URL`, `E2E_WEB_URL`, `E2E_DATABASE_URL`, `PLATFORM_API_KEY`.

## Agregar un caso

Crea `apps/api/e2e/<tema>.e2e.test.ts`. Usa `world()` para obtener las tiendas `a` y `b` (tokens e ids),
`as(tienda, 'admin' | 'cashier')` para llamar la API y `publicOf(tienda)` para rutas sin login. Revisa los tipos con
`pnpm --filter @storehub/api typecheck:e2e`.

## Landing y demo en vivo

- `docker compose up` crea la tienda demo "Café Demo StoreHub" (servicio `demo-seed`, `apps/api/src/scripts/seed-demo-store.ts`).
  La landing está en http://localhost:3000/ y la API de la demo en `/api/public/demo/*`.
- `pnpm e2e` incluye `landing-demo.e2e.test.ts` (token, límites, caducidad, tiendas reales intactas).
- Navegador con las imágenes de producción (escritorio, iPhone y Android emulados): `node scripts/browser-landing.mjs`
  (arriba del archivo está el comando para levantar web y API en `production`).
- En Compose no hay Wallet: las pruebas "instalan" la tarjeta con un registro de iPhone (`apple_pass_registrations`) o abriendo el enlace de Google
  (`google_link_opened_at`). Los avisos reales de "Ganar mi premio", cumpleaños, "Te extrañamos" y oferta solo se ven en un teléfono.
- Carga: `node scripts/landing-load.mjs 10 50 100` (no mide la firma real del pase: no hay certificados en Compose).
- Capturas reales de la landing: `node scripts/landing-screenshots.mjs` (siembra una tienda local con datos inventados y la borra).

## Qué NO cubre

- **Apple Wallet**: sin certificados no se genera ningún `.pkpass` ni hay notificaciones push (APNs). La inscripción
  devuelve `appleUrl: null`.
- **Google Wallet**: sin cuenta de servicio no hay clases, objetos ni enlaces de guardado. `googleUrl: null`.
- **Mercado Pago real**: Point usa el simulador en memoria. No se prueba el formato real de la API de MP, ni la
  verificación contra el token y la terminal de la tienda (el simulador no distingue tiendas), ni Checkout Pro
  (contenido, SEC-004/006).
- **Correo (Resend)**: no se envía nada; las pruebas leen el token de recuperación de la base.
- **Navegador**: la suite e2e solo llama la API. Las pruebas de UI están en la suite de navegador (abajo).
- **Infraestructura**: k3s, Pulumi, ingress, TLS, dominios propios y el rolling deploy.
- Datos reales de producción: la base local solo tiene el seed y las tiendas de prueba.

## Worker (scheduled loyalty notices)

The `worker` service runs `apps/api/src/worker.ts` (pg-boss queue in the `pgboss` schema; tick every 15 min).
To run one tick on demand (what the e2e suite does):

```bash
cd apps/api && DATABASE_URL=postgres://storehub:storehub@localhost:5432/storehub npx tsx src/scripts/notices-tick.ts
```

## Several stacks at once (parallel worktrees)

Ports are configurable, so each worktree can run its own stack without touching the others:

```bash
export COMPOSE_PROJECT_NAME=storehub-mytask POSTGRES_PORT=45432 REDIS_PORT=46379 GARAGE_PORT=49000 API_PORT=43001 WEB_PORT=43000
docker compose up --build -d
E2E_API_URL=http://localhost:43001 E2E_WEB_URL=http://localhost:43000 \
E2E_DATABASE_URL=postgres://storehub:storehub@localhost:45432/storehub pnpm e2e
```

## Rate limits between runs

Request limits live in the API process memory (enrollment: 60 per hour per IP). Running the suite several
times within an hour from localhost hits them (HTTP 429). Restart the API before re-running:
`docker compose restart api`.

## Banderas internas (feature flags)

Algunas funciones en desarrollo se encienden por tienda con una bandera interna (tabla `feature_flags`), no desde la plataforma.
En local: `node scripts/feature-flag.mjs --target-container storehub-<proyecto>-postgres-1 <slug> point-server-order on|off|status`
(usa el usuario `storehub` de la base local). La API la lee con caché de 5 s: espera unos segundos después de cambiarla. Los e2e
la escriben directo en la tabla y esperan a que `GET /api/admin/point/mock-status` (`serverOrder`) refleje el cambio.

## Probar la imagen de producción

`docker compose up` usa la imagen de desarrollo (`tsx watch` con el código montado). Para probar cambios en el build o en
cómo arranca el API/worker (Dockerfile, `apps/api/build.mjs`, comando del worker), usa la imagen de producción:

```bash
docker compose -f docker-compose.yml -f docker-compose.prod-image.yml up --build -d
pnpm e2e
```

El API y el worker corren JS compilado con `node` (`apps/api/dist/server.js` y `worker.js`). Los scripts de operación
siguen corriendo con tsx dentro del contenedor: `cd /app/apps/api && tsx src/scripts/<script>.ts`.

La **web también corre de producción** (build standalone de Next, no `next dev`): en desarrollo React StrictMode monta
dos veces y el escáner de cámara falla. Como en el clúster, la web llama rutas relativas (`/api/...`) y las reparte un
servicio `edge` (nginx, `docker/edge.dev.conf`) que hace de ingress: **un solo origen**, `http://localhost:${WEB_PORT}`,
con `/api` hacia el API y lo demás hacia la web. La web ya no publica su propio puerto. Con `NEXT_PUBLIC_API_URL`
vacío (como en el clúster) el login funciona sin un proxy por script. Los scripts `scripts/browser-*.mjs` siguen sirviendo:
levantan su propio proxy hacia `WEB_PORT` y el API. Tras cambiar código de la web hay que reconstruir
(`docker compose -f docker-compose.yml -f docker-compose.prod-image.yml up --build -d web`) y reiniciar `edge`
(nginx guarda la dirección del contenedor al arrancar: `docker compose ... restart edge`).

## Suite de navegador

Pruebas de UI con Chrome real contra la **imagen de producción** de la web (`apps/web/e2e-browser`). Es lo que AGENTS.md pide
para cambios de web, sesiones, permisos o caché.

```bash
docker compose -f docker-compose.yml -f docker-compose.prod-image.yml up --build -d
pnpm e2e:browser
```

Con otro stack (puertos propios, ver "Several stacks at once"):

```bash
E2E_API_URL=http://localhost:43001 E2E_WEB_URL=http://localhost:43000 \
E2E_DATABASE_URL=postgres://storehub:storehub@localhost:45432/storehub pnpm e2e:browser
```

La primera vez baja Chrome for Testing (versión fija en `e2e-browser/browser-version.ts`, unos 150 MB en
`~/.cache/storehub-e2e-browsers`). El Chrome del sistema no se usa, para que una actualización automática no cambie
resultados (`E2E_CHROME_PATH` lo reemplaza, con aviso). Tarda unos 3 minutos.

Por qué puppeteer-core y no Playwright: los scripts de `scripts/browser-*.mjs` ya usan puppeteer-core, así que hay un solo
motor de navegador en el repo; el ejecutor es vitest, que la web ya tiene. Playwright habría traído su propio ejecutor y su
propio juego de navegadores. Dependencias nuevas (solo de desarrollo, versiones exactas): `puppeteer-core`,
`@puppeteer/browsers` (descarga el Chrome fijo) y `postgres` (limpieza).

Qué hace:

1. **Arranque** (`global-setup.ts`): comprueba que `/api` llegue al API desde el origen de la web, borra tiendas `e2e-web-*`
   de corridas rotas y crea tres tiendas: con POS y Lealtad (dos administradores, un cajero, un cajero sin permiso de
   descuento, programa, producto y caja abierta), solo Lealtad y solo POS. Los usuarios nacen con el cambio de contraseña
   resuelto, menos los de `password.spec.ts`. Correos `@e2e-web-*.invalid`.
2. **Pruebas** (una a la vez, cada una en su propio contexto de navegador):
   - `admin`: login por el formulario, las 13 secciones del menú abren, **recargar cada una con la sesión abierta no se queda
     en "Cargando…"**, el administrador ve el descuento en el POS.
   - `identity` (SEC-014): al cerrar sesión y entrar otro usuario en la misma pestaña, con respuestas lentas, nunca aparecen los
     datos del primero (otra tienda y misma tienda).
   - `cashier`: el cajero solo ve POS, Ventas y Lealtad (escáner y búsqueda de tarjetas); las URL prohibidas no abren; sin
     `sales.discount` no se ofrece el descuento.
   - `password`: cambio obligatorio de contraseña: el usuario nuevo no abre el panel por URL, cambia la clave y entra; si se
     vuelve a marcar con la sesión abierta, la siguiente carga lo manda a la pantalla de cambio.
   - `notifications`: los tres grupos, un aviso de cobro, marcarlo como visto.
   - `products`: tienda solo de Lealtad y tienda solo de POS: el menú, las URL del otro producto y las llamadas a la API
     (sin 403 en el uso normal).
   - `loyalty-signup`: el cliente crea su tarjeta desde la página pública y el dueño la ve en Tarjetas.
3. **Limpieza**: borra sus tiendas directo en Postgres (ventas primero) y falla si queda alguna. Las capturas de las pruebas
   que fallan quedan en `apps/web/e2e-browser/test-results/` (ignorado por git).

Seguridad: se niega a correr si la API, la web o la base no están en `localhost`, y el navegador aborta cualquier petición a
otro host. Variables: `E2E_API_URL`, `E2E_WEB_URL`, `E2E_DATABASE_URL`, `PLATFORM_API_KEY` (mismos nombres que la suite del
API). El límite de login vive en la memoria del API: entre corridas completas reinicia con `docker compose restart api`.

No cubre: Apple Wallet, Google Wallet y Mercado Pago (ver "Qué NO cubre"), ni la cámara real. Los tipos de la suite se revisan con `pnpm --filter @storehub/web exec tsc -p e2e-browser/tsconfig.json`.
Todavía no corre en CI (INF-15).
