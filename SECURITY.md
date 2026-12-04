# Seguridad — registro y remediación

Última revisión: 2026-12-04.

Este archivo registra hallazgos, mitigaciones y verificaciones sin incluir credenciales, tokens, contraseñas, direcciones IP públicas, rutas de llaves privadas ni instrucciones de acceso. Los runbooks sensibles y los valores reales deben permanecer en el gestor de secretos y la documentación privada de operaciones.

## Estados

- **Abierto**: existe riesgo sin una corrección suficiente.
- **Contenido**: se bloqueó o redujo el riesgo; falta la solución definitiva.
- **Corregido en código**: el cambio existe en el árbol de trabajo, pero aún requiere despliegue y verificación en el entorno afectado.
- **Verificado**: se comprobó el comportamiento con pruebas automatizadas o una prueba real documentada.
- **Cerrado**: corrección desplegada y verificada; rotación, limpieza e investigación posteriores también completadas.

Una corrección mergeada no equivale a una incidencia cerrada.

## Acciones inmediatas del propietario

Estas acciones requieren acceso operativo y no se completan mediante cambios de código:

1. Desplegar primero la corrección de SEC-001 en producción y verificar que `/api/public/info` no expone credenciales.
2. Inmediatamente después de ese despliegue —no antes— rotar el Access Token de Point en Mercado Pago, actualizarlo en Configuración y comprobar que el anterior ya no funciona.
3. Después del despliegue, rotar las contraseñas de administrador y las claves de plataforma que estuvieron escritas en `TECH_DEBT.md`.
4. Revisar logs de acceso, ventas, webhooks y movimientos de Mercado Pago durante el periodo de exposición.
5. Opcional, solo después de completar todas las rotaciones: limpiar las credenciales y los datos sensibles del historial de Git. El repositorio es privado y, una vez rotadas las credenciales que estuvieron en `TECH_DEBT.md`, lo que permanece en el historial ya no es utilizable. Reescribir el historial cambia todos los hashes y tags (los YAML de Pulumi referencian versiones), así que se hará únicamente si el propietario lo decide; no es un paso requerido.
6. Registrar aquí la fecha y el entorno de cada rotación, despliegue y verificación, sin copiar los valores nuevos.

## Registro de hallazgos

| ID | Severidad | Hallazgo | Estado | Siguiente acción |
|---|---|---|---|---|
| SEC-001 | Crítica | `/api/public/info` devolvía credenciales de pago dentro de la configuración del tenant | Corregido en código; verificado localmente; rotación y despliegue pendientes | Desplegar primero, verificar la respuesta pública real y rotar inmediatamente después |
| SEC-002 | Crítica | Contraseñas administrativas y claves de plataforma escritas en un archivo versionado | Corregido en código; rotación e historial pendientes | Desplegar, rotar, limpiar historial y revisar accesos |
| SEC-003 | Crítica | El middleware no comprobaba que el usuario autenticado perteneciera al tenant resuelto | Corregido en código; verificado localmente; despliegue pendiente | Desplegar y probar accesos cruzados con dos tenants reales |
| SEC-004 | Crítica | Checkout en línea aceptaba nombres, cantidades y precios calculados por el navegador | Contenido; verificado localmente; despliegue pendiente | Reconstruir con pedido y precios server-side antes de reactivar |
| SEC-005 | Crítica | Point permite registrar una venta aprobada con datos del navegador sin verificar la orden en Mercado Pago | Verificación de orden, idempotencia (`point_order_id` + índice único + carrera 23505), sobrepago registrado como propina, total compartido en el POS y reintentos solo transitorios: corregidos en código y verificados localmente; despliegue pendiente. **Sub-hallazgo (precios del cliente): corregido en código, verificado localmente; despliegue pendiente.** `register-sale` calcula en el servidor los precios de producto y modificadores desde la BD (`priceSaleItems` compartida de SEC-021, sin overrides) y las campañas (`applyActiveCampaigns`); se exige que lo pagado cubra el total del servidor más la propina, el sobrepago se registra como propina y el carrito desactualizado no se rechaza. **Regla «el cobro Point es final» (corregida en código, verificada localmente; despliegue pendiente):** el precio server-side de Point es tolerante (`lenient`): omite la comprobación de stock (puede quedar negativo, con advertencia en logs), registra productos desactivados y extras desactivados o desligados a mitad de la venta con precio de la BD (con advertencia en logs), y solo rechaza falsificación (producto o extra inexistente o de otro tenant) con el mensaje «El cobro sí se hizo en la terminal. No vuelvas a cobrar: avísale al administrador para registrar la venta.» El POS nunca reintenta el cobro ni muestra instrucciones de carrito tras una orden pagada (`registerPointSale` extraído y probado). El descuento manual se honra, se limita al rango [0, total de artículos] y se audita (`point_manual_discount`) sin `sales.override_price`; la compuerta de permiso quedó registrada como SEC-024 | Desplegar y probar contra el mock en staging (cobro con y sin propina, con y sin campaña, extras repetidos, registro duplicado, subpagado y sobrepagado, stock insuficiente y producto/extra desactivado a mitad de la venta). Verificar en producción que las configs de campaña coinciden con la lógica del POS. Migración: comprobación de duplicados ya ejecutada por el propietario (135 ventas Point, 0 duplicados) |
| SEC-006 | Alta | Webhook de pagos sin idempotencia por constraint y con un producto placeholder incompatible con la FK | Contenido; verificado localmente; despliegue pendiente | Reconciliar pagos existentes y rediseñar el flujo antes de reactivar |
| SEC-007 | Alta | `PLATFORM_API_KEY` se distribuía mediante ConfigMap | Corregido en código; despliegue pendiente | Desplegar y comprobar Secret/ConfigMap en ambos entornos |
| SEC-008 | Alta | Dependencias de producción con avisos críticos/altos; la auditoría inicial reportó 101 hallazgos | Abierto | Triaje de explotabilidad y actualización coordinada a versiones soportadas |
| SEC-009 | Alta | Ventas, stock, caja y puntos usan operaciones no transaccionales y lecturas/escrituras con carreras | Abierto | Implementar transacciones, constraints, idempotencia y pruebas de concurrencia |
| SEC-010 | Alta | Aislamiento de tenants depende de filtros de aplicación; no hay RLS ni rol de aplicación sin privilegios | Abierto | Mantener guardas centrales, añadir pruebas y posteriormente rol restringido/RLS |
| SEC-011 | Media | Consulta pública de modificadores no limitaba el producto al tenant resuelto | Corregido en código; verificado localmente; despliegue pendiente | Desplegar y comprobar acceso cruzado contra entornos reales |
| SEC-012 | Media | Datos de conexión, acceso, red y recuperación incluidos en documentación versionada | Corregido en código; historial pendiente | Conservar runbooks en documentación privada y limpiar historial |
| SEC-013 | Media | No había escaneo automático de secretos en cambios nuevos | Verificado en CI (commit 15e9695: Gitleaks 8.30.1, 0 hallazgos; Build & Deploy pasó). El propietario confirmó la regla de Mercado Pago contra los tres tokens reales almacenados sin exponerlos | Habilitar escaneo histórico tras la limpieza opcional del historial (acción 5) |
| SEC-014 | Media | Caché de consultas del frontend no tenía aislamiento explícito por tenant | Corregido en código; verificado en navegador; despliegue pendiente | Desplegar y comprobar cambio de tenant, logout y login con otro usuario en entornos reales |
| SEC-015 | Media | JWT tiene fallback de desarrollo y access/refresh tokens no se distinguen por tipo o audience | Abierto | Validar entorno al arrancar y separar tipos, rotación y revocación |
| SEC-016 | Alta | No hay respaldo automático fuera del VPS ni prueba de restauración documentada; hoy todo respaldo vive en el mismo VPS más la laptop del propietario, y perder el VPS es el peor escenario realista | Abierto | Proponer primero un diseño (cifrado, automatizado, fuera del VPS, con prueba de restauración documentada) y revisarlo antes de implementar |
| SEC-017 | Alta | No hay monitoreo central de errores, alertas de pagos o synthetics de Wallet | Abierto | Añadir error tracking, alertas y pruebas sintéticas con redacción de datos |
| SEC-018 | Alta | Exposición confirmada: el kubelet (10250) y el puerto 32467 son alcanzables desde internet | Abierto; confirmado desde afuera del VPS | Elaborar un plan con reglas exactas, cómo mantener operativas las redes pod/service de k3s y Traefik, y pasos de rollback. Es trabajo de host/infra: no aplicar nada en el servidor; se revisa y aplica en conjunto |
| SEC-019 | Media | Límites de peticiones en memoria varían con el número de réplicas | Abierto | Usar Redis y probar límites distribuidos |
| SEC-020 | Media | Errores 500 pueden devolver mensajes internos y varias rutas usan casts sin validación de entrada | Abierto | Respuestas de error seguras, IDs de correlación y schemas de entrada/salida |
| SEC-021 | Alta | `POST /api/admin/sales` aceptaba precios y modificadores del navegador sin exigir siempre permiso y razón para cambios de precio | Corregido en código; verificado localmente; despliegue pendiente | Desplegar y verificar overrides y modificadores en staging/producción. Incluye extras repetibles con cantidad (fusionados y validados 1–10 en el servidor) y mensajes de error en español para el cajero |
| SEC-022 | Alta | Cambio de contraseña no exige la contraseña actual, incluso cuando no hay `mustChangePassword` | Abierto | Exigir la contraseña actual salvo en el flujo de cambio obligatorio; añadir pruebas |
| SEC-023 | Media | CORS usa `origin: true` y refleja cualquier origen | Abierto | Defensa en profundidad (no es una exposición abierta: las rutas admin autentican con Bearer y la única cookie, `refreshToken`, es httpOnly, SameSite=Lax, path=/api/auth, así que un origen ajeno no puede actuar como el usuario). Reemplazar por allowlist de dominio de plataforma, subdominios y custom domains registrados; probar orígenes rechazados |
| SEC-024 | Alta | El descuento manual no exige permiso, ni en `POST /api/admin/sales` ni en `register-sale`: un cajero puede aplicar cualquier descuento (misma clase de fraude que SEC-021) | Abierto | Exigir un permiso (p. ej. `sales.override_price` o uno nuevo `sales.discount`) más una entrada de auditoría, en ambos endpoints; hoy el descuento manual en Point se honra, se limita al rango válido y se audita (`point_manual_discount`) cuando el usuario no puede cambiar precios. Proponer la compuerta en un lote posterior |

## Contención temporal de pagos

Mientras SEC-004 y SEC-006 no tengan una implementación definitiva:

- No se deben crear preferencias nuevas de checkout en línea.
- No se deben crear ventas desde el webhook de Mercado Pago. Las notificaciones de pago reciben 200 para evitar reintentos y quedan registradas para conciliación manual.
- Point y `register-sale` siguen operativos por decisión del propietario; SEC-005 permanece abierto y no se considera contenido.
- Cualquier pago online recibido durante la contención debe reconciliarse manualmente.
- La reactivación del checkout no debe hacerse con un simple feature flag: requiere pedido y cálculo server-side, verificación del proveedor, constraints de idempotencia y pruebas de integración.

Decisión del 2026-12-02: SEC-005 queda abierto y el riesgo fue aceptado por el propietario porque Point es una operación diaria de ingresos y el actor ya requiere una cuenta autenticada con `sales.create`.

## Siguiente remediación acordada

Revisión del 2026-12-03 (ajustes del propietario):

1. SEC-013 (allowlist de Gitleaks): completada en código y verificada localmente; pendiente de revisión y del próximo push para confirmar el workflow en CI.
2. SEC-005 (Point): único hallazgo crítico aún abierto y está en la ruta de ingresos diaria. Notas de implementación:
   - Idempotencia con columna nullable `point_order_id` e índice único, backfill desde `notes = 'point:<orderId>'`; antes de la migración, comprobar en producción que no existen duplicados (una migración que falla rompe el despliegue).
   - Migraciones manuscritas, idempotentes, en `packages/db/migrations/`, registradas a mano en `packages/db/migrations/meta/_journal.json`. No usar drizzle-kit generate.
   - La verificación usa el Point access token del tenant (recién rotado por el propietario). Desarrollar y probar contra el mock de Point en staging.
   - No romper cobros reales: Mercado Pago puede reportar la orden con retraso; manejar «aún en proceso» con reintento/sondeo breve y nunca rechazar un pago realmente aprobado.
   - Pruebas: aprobada; pendiente y luego aprobada; rechazada o cancelada; importe distinto; orden de otro tenant; `register-sale` duplicado (devuelve la venta existente sin crear otra).
3. SEC-022 (change password): alta, pequeña y autocontenida, explotable hoy con una sesión robada; antes del rebuild del checkout.
4. SEC-018 (firewall del host): exposición real confirmada (10250 y 32467 alcanzables desde internet). Solo escribir el plan (reglas exactas, continuidad de k3s/Traefik, rollback); no aplicar nada en el servidor. Se revisa y aplica en conjunto.
5. SEC-016 (respaldos fuera del VPS): proponer el diseño (cifrado, automatizado, fuera del VPS, prueba de restauración documentada) antes de implementar.
6. SEC-015 (JWT) y SEC-023 (CORS; defensa en profundidad, no exposición abierta).
7. SEC-004 y SEC-006 (checkout online): solo cuando el negocio quiera pagos en línea; la contención sigue activa y ningún tenant de producción la usa.
8. El resto (SEC-008 a SEC-010, SEC-017, SEC-019, SEC-020) por prioridad operativa. SEC-024 (descuento manual sin permiso, registrada el 2026-12-04 durante SEC-005) se propone como lote posterior: exigir `sales.override_price` o un nuevo `sales.discount` más auditoría, en `POST /api/admin/sales` y `register-sale`.

Reglas de trabajo: un hallazgo por lote, cambios en el árbol de trabajo sin commit ni push, mensajes al usuario en español (logs y comentarios en inglés), SECURITY.md actualizado con lo verificado y lo no verificado, y en infra nunca ramificar por nombre de stack: usar valores de config en los YAML de Pulumi.

## Evidencia y verificación

| Fecha | ID(s) | Verificación | Resultado |
|---|---|---|---|
| 2026-12-02 | SEC-001, SEC-003, SEC-004, SEC-006, SEC-011, SEC-021 | `pnpm --filter @storehub/api exec vitest run src/__tests__/public-info.test.ts src/__tests__/public-product-tenant.test.ts src/__tests__/tenant-authorization.test.ts src/__tests__/payment-containment.test.ts src/__tests__/sale-price-enforcement.test.ts` | 5 archivos y 18 pruebas pasan; cubren sanitización, tenant cruzado, checkout/webhook y precios |
| 2026-12-02 | Todos los cambios del API | `pnpm --filter @storehub/api test` | 25 archivos y 295 pruebas pasan |
| 2026-12-02 | Cambios del API | `pnpm --filter @storehub/api build` | Correcto |
| 2026-12-02 | SEC-014 y cambios del frontend | `pnpm --filter @storehub/web test`, `pnpm --filter @storehub/web build` y prueba con navegador local | 4 archivos y 24 pruebas pasan; build correcto; el refresh del mismo usuario no limpia la caché, cambiar de usuario sí la refresca, y la URL admin de custom domain carga por middleware |
| 2026-12-02 | SEC-007 | `pnpm exec tsc --noEmit` desde `infra/` | Correcto; no se hizo despliegue |
| 2026-12-02 | SEC-002, SEC-012 | Revisión dirigida de `TECH_DEBT.md` con patrones de tokens, llaves privadas, IPs y rutas de respaldo | Sin coincidencias en el archivo actual; no sustituye limpieza del historial ni escaneo completo |
| 2026-12-02 | SEC-013 | Revisión y parseo YAML de `.github/workflows/security.yml` | Sintaxis correcta; workflow añadido con `--no-git --redact`; no ejecutado localmente porque Gitleaks no está instalado y el daemon de Docker no está disponible |
| 2026-12-03 | SEC-013 | Gitleaks 8.30.1 (binario temporal en /tmp) sobre un árbol limpio equivalente al checkout de CI, con `.gitleaks.toml` (allowlist de valores exactos: llaves Garage de desarrollo y fixture `tok-1234567890abcdef`; regla propia `mercado-pago-access-token`) y versión fijada `GITLEAKS_VERSION: 8.30.1` en el workflow (la 8.24.3 por defecto ignora `[[allowlists]]`) | 0 hallazgos en el árbol actual; pruebas negativas en la copia temporal: token falso APP_USR-… detectado, token falso TEST-… detectado, claves públicas MP (formato UUID) no detectadas, y un secreto falso genérico en `.env.example` también detectado (exit 1) — ningún falso tocó el repo |
| 2026-12-03 | SEC-021 (extras repetibles y errores en español) | `pnpm --filter @storehub/api exec vitest run src/__tests__/sale-price-enforcement.test.ts src/__tests__/tenant-authorization.test.ts src/__tests__/payment-containment.test.ts src/__tests__/public-info.test.ts` | 4 archivos y 25 pruebas pasan; cubren cantidad ×N, fusión de extras repetidos, límites 1–10, overrides y mensajes en español |
| 2026-12-03 | Todos los cambios del API y del frontend | `pnpm --filter @storehub/api test`, `pnpm --filter @storehub/api build`, `pnpm --filter @storehub/web test`, `pnpm --filter @storehub/web build` | API: 25 archivos y 303 pruebas pasan; web: 4 archivos y 24 pruebas pasan; builds correctos |
| 2026-12-03 | SEC-013 (cierre) | Run de CI del commit 15e9695 (revisado por el propietario) y confirmación de la regla `mercado-pago-access-token` contra los tres tokens reales almacenados, sin exponerlos | Gitleaks 8.30.1, 0 hallazgos; Build & Deploy correcto; los tres tokens reales coinciden con la regla |
| 2026-12-03 | SEC-005 | `pnpm --filter @storehub/api exec vitest run src/__tests__/point-register-sale.test.ts`; luego `pnpm --filter @storehub/api test`, `pnpm --filter @storehub/api build`, `pnpm --filter @storehub/web test`, `pnpm --filter @storehub/web build` | 12 pruebas nuevas pasan (aprobada, en-proceso→aprobada, cancelada, monto distinto, orden inexistente/otro tenant, terminal distinta, pendiente tras reintentos, duplicada, carrera 23505, mock pagada/cancelada/pendiente); API: 26 archivos y 315 pruebas pasan; builds de API y web correctos |
| 2026-12-03 | SEC-005 (migración 0032) | Ejecutada por el propietario contra producción dentro de una transacción con rollback | Backfill de 135 ventas Point sin duplicados; la columna desapareció tras el rollback |
| 2026-12-04 | SEC-005 (correcciones de revisión) | `npx tsc --noEmit -p apps/api/tsconfig.json`, `pnpm --filter @storehub/api test`, `pnpm --filter @storehub/web test`, `pnpm --filter @storehub/web build`, `npx tsc --noEmit` en `infra/` | Total compartido `computePosTotal` (campaña incluida con propina); sobrepago aceptado y registrado como propina (real y mock), subpago rechazado, tolerancia de centavo; reintentos solo en 409/502/red con mensaje del servidor en rechazos definitivos. API: 319 pruebas; web: 28 pruebas en 5 archivos; builds y tsc correctos |
| 2026-12-04 | SEC-005 (precios server-side en `register-sale`) | `npx tsc --noEmit -p apps/api/tsconfig.json`, `pnpm --filter @storehub/api test`, `pnpm --filter @storehub/web test`, `pnpm --filter @storehub/web build`, `npx tsc --noEmit` en `infra/` | Función compartida `priceSaleItems`/`applyActiveCampaigns` (`apps/api/src/lib/sale-pricing.ts`) usada por `POST /api/admin/sales` y `register-sale`; SEC-021 intacto (17 pruebas). 25 pruebas de `register-sale` pasan: precios de BD, carrito desactualizado (registra a precio del servidor, diferencia como propina), fraude (cobrado $10, productos $100 → 400), campaña calculada en el servidor y auditada, extras repetidos ×2, extra no ligado rechazado, descuento manual auditado sin permiso y no auditado con `sales.override_price`, descuento negativo ignorado. Paridad POS↔servidor: nueva `apps/web/src/lib/pos-campaigns.ts` extraída y 8 pruebas de paridad contra `calculateCampaigns` (3x2, porcentaje, redondeo, filtro por día, prioridad, líneas repetidas, vacío). API: 26 archivos y 328 pruebas; web: 6 archivos y 36 pruebas; builds y tsc correctos |
| 2026-12-04 | SEC-005 («el cobro Point es final») | `npx tsc --noEmit -p apps/api/tsconfig.json`, `pnpm --filter @storehub/api exec vitest run src/__tests__/point-register-sale.test.ts src/__tests__/sale-price-enforcement.test.ts`, `pnpm --filter @storehub/web exec vitest run src/lib/__tests__/point-register.test.ts` | Precio tolerante (`lenient`) en `priceSaleItems`: orden pagada con stock insuficiente se registra (deducción corre a negativo), producto desactivado a mitad de la venta se registra a precio de BD, extra desactivado o desligado a mitad de la venta se cobra a precio de BD; falsificación (producto inexistente/otro tenant, extra inexistente/otro tenant) rechazada con «El cobro sí se hizo en la terminal. No vuelvas a cobrar: avísale al administrador para registrar la venta.» y sin consultar MP ni insertar. POS: `registerPointSale` extraído a `apps/web/src/lib/point-register.ts`; 4 pruebas: 400 definitivo no reintenta y devuelve el mensaje del servidor tal cual, 409/502/red reintentan solo el registro, tras 5 fallos se rinde con el aviso genérico de pago acreditado. SEC-021 intacto (17 pruebas); 46 pruebas de API en los dos archivos |
| 2026-12-04 | SEC-005 («el cobro Point es final», Compose e2e) | Stack fresco: `docker compose down -v && docker compose up --build -d` (migrate Exited 0, `/health` ok); `pnpm e2e` dos corridas seguidas (Node v22.23.5); advertencias verificadas con `docker compose logs api` | 5 archivos y 47 pruebas pasan en ambas corridas (la limpieza borra las tiendas e2e-*; la segunda corrida no deja residuos). Casos nuevos en `apps/api/e2e/point.e2e.test.ts` (HTTP real contra la API del contenedor, POINT_MOCK): stock insuficiente → orden pagada registrada y stock -1; producto desactivado entre cobro y registro → registrada a precio de BD; extra desactivado a mitad de la venta → precio de BD; producto y extra de otra tienda → 400 «El cobro sí se hizo…» sin crear venta. Las advertencias lenient (stock negativo, producto inactivo, extra inactivo/desligado) aparecen en los logs del contenedor en ambas corridas |

Limitaciones de esta verificación:

- El shell local usa Node 20.15.0, mientras el proyecto exige Node 22.23.4 o superior. Las pruebas y builds anteriores pasaron con esa advertencia; CI debe repetir la verificación con Node 22.
- `pnpm test` en la raíz queda bloqueado por la ausencia preexistente de `packages/schemas/tsconfig.json`. Las suites de API y web se ejecutaron directamente y pasaron.
- `pnpm lint` no ejecuta tareas porque los paquetes no definen scripts de lint. El build de Next.js sí completó sus comprobaciones de lint y tipos para web.
- La comprobación standalone `tsc --noEmit --incremental false` de web tiene un error preexistente por un `@ts-expect-error` innecesario en `src/lib/__tests__/api.test.ts`; no está relacionado con estos cambios. El build de producción de web pasa.
- `pnpm --filter @storehub/db build` (tsc --noEmit) falla por un error preexistente en `packages/db/src/seed.ts:15` (binding sin tipo), reproducible en el árbol limpio sin estos cambios; no está relacionado con SEC-005. Los builds de API y web, que compilan el schema, pasan.
- No se ejecutaron migraciones contra ninguna base de datos de staging o producción y no se tocó el servidor. Las migraciones sí se aplicaron en el stack local de Docker Compose (`migrate` Exited 0) para la corrida e2e del 2026-12-04.
- No se reescribió el historial (acción opcional 5), no se desplegó infraestructura o aplicación en este lote y no se hicieron pruebas contra staging o producción.

Al cerrar un hallazgo, añadir el comando o procedimiento usado, entorno, fecha y resultado. No adjuntar respuestas que contengan tokens, datos personales o información de conexión.
