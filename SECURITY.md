# Seguridad — registro y remediación

Última revisión: 2026-12-02.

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
5. Limpiar las credenciales y los datos sensibles del historial de Git. Coordinar el rewrite y el push forzado; después, revocar clones o referencias públicas cuando corresponda.
6. Registrar aquí la fecha y el entorno de cada rotación, despliegue y verificación, sin copiar los valores nuevos.

## Registro de hallazgos

| ID | Severidad | Hallazgo | Estado | Siguiente acción |
|---|---|---|---|---|
| SEC-001 | Crítica | `/api/public/info` devolvía credenciales de pago dentro de la configuración del tenant | Corregido en código; verificado localmente; rotación y despliegue pendientes | Desplegar primero, verificar la respuesta pública real y rotar inmediatamente después |
| SEC-002 | Crítica | Contraseñas administrativas y claves de plataforma escritas en un archivo versionado | Corregido en código; rotación e historial pendientes | Desplegar, rotar, limpiar historial y revisar accesos |
| SEC-003 | Crítica | El middleware no comprobaba que el usuario autenticado perteneciera al tenant resuelto | Corregido en código; verificado localmente; despliegue pendiente | Desplegar y probar accesos cruzados con dos tenants reales |
| SEC-004 | Crítica | Checkout en línea aceptaba nombres, cantidades y precios calculados por el navegador | Contenido; verificado localmente; despliegue pendiente | Reconstruir con pedido y precios server-side antes de reactivar |
| SEC-005 | Crítica | Point permite registrar una venta aprobada con datos del navegador sin verificar la orden en Mercado Pago | Abierto — riesgo aceptado por el propietario hasta implementar verificación server-side | Verificar orden, tenant, estado e importe; hacer `register-sale` idempotente con constraint único |
| SEC-006 | Alta | Webhook de pagos sin idempotencia por constraint y con un producto placeholder incompatible con la FK | Contenido; verificado localmente; despliegue pendiente | Reconciliar pagos existentes y rediseñar el flujo antes de reactivar |
| SEC-007 | Alta | `PLATFORM_API_KEY` se distribuía mediante ConfigMap | Corregido en código; despliegue pendiente | Desplegar y comprobar Secret/ConfigMap en ambos entornos |
| SEC-008 | Alta | Dependencias de producción con avisos críticos/altos; la auditoría inicial reportó 101 hallazgos | Abierto | Triaje de explotabilidad y actualización coordinada a versiones soportadas |
| SEC-009 | Alta | Ventas, stock, caja y puntos usan operaciones no transaccionales y lecturas/escrituras con carreras | Abierto | Implementar transacciones, constraints, idempotencia y pruebas de concurrencia |
| SEC-010 | Alta | Aislamiento de tenants depende de filtros de aplicación; no hay RLS ni rol de aplicación sin privilegios | Abierto | Mantener guardas centrales, añadir pruebas y posteriormente rol restringido/RLS |
| SEC-011 | Media | Consulta pública de modificadores no limitaba el producto al tenant resuelto | Corregido en código; verificado localmente; despliegue pendiente | Desplegar y comprobar acceso cruzado contra entornos reales |
| SEC-012 | Media | Datos de conexión, acceso, red y recuperación incluidos en documentación versionada | Corregido en código; historial pendiente | Conservar runbooks en documentación privada y limpiar historial |
| SEC-013 | Media | No había escaneo automático de secretos en cambios nuevos | Corregido en código; ejecución en CI pendiente | Comprobar el workflow en CI; habilitar escaneo histórico tras sanearlo |
| SEC-014 | Media | Caché de consultas del frontend no tenía aislamiento explícito por tenant | Corregido en código; verificado en navegador; despliegue pendiente | Desplegar y comprobar cambio de tenant, logout y login con otro usuario en entornos reales |
| SEC-015 | Media | JWT tiene fallback de desarrollo y access/refresh tokens no se distinguen por tipo o audience | Abierto | Validar entorno al arrancar y separar tipos, rotación y revocación |
| SEC-016 | Alta | No hay respaldo automático fuera del VPS ni prueba de restauración documentada | Abierto | Automatizar respaldos cifrados externos y ejecutar un ejercicio de restauración |
| SEC-017 | Alta | No hay monitoreo central de errores, alertas de pagos o synthetics de Wallet | Abierto | Añadir error tracking, alertas y pruebas sintéticas con redacción de datos |
| SEC-018 | Alta | El firewall del host y los puertos administrativos figuraban como pendientes | Abierto; estado real no verificado | Revisar el estado actual y restringir administración sin romper redes del cluster |
| SEC-019 | Media | Límites de peticiones en memoria varían con el número de réplicas | Abierto | Usar Redis y probar límites distribuidos |
| SEC-020 | Media | Errores 500 pueden devolver mensajes internos y varias rutas usan casts sin validación de entrada | Abierto | Respuestas de error seguras, IDs de correlación y schemas de entrada/salida |
| SEC-021 | Alta | `POST /api/admin/sales` aceptaba precios y modificadores del navegador sin exigir siempre permiso y razón para cambios de precio | Corregido en código; verificado localmente; despliegue pendiente | Desplegar y verificar overrides y modificadores en staging/producción. Incluye extras repetibles con cantidad (fusionados y validados 1–10 en el servidor) y mensajes de error en español para el cajero |
| SEC-022 | Alta | Cambio de contraseña no exige la contraseña actual, incluso cuando no hay `mustChangePassword` | Abierto | Exigir la contraseña actual salvo en el flujo de cambio obligatorio; añadir pruebas |
| SEC-023 | Media | CORS usa `origin: true` y refleja cualquier origen | Abierto | Permitir solo dominio de plataforma, subdominios y custom domains registrados; probar orígenes rechazados |

## Contención temporal de pagos

Mientras SEC-004 y SEC-006 no tengan una implementación definitiva:

- No se deben crear preferencias nuevas de checkout en línea.
- No se deben crear ventas desde el webhook de Mercado Pago. Las notificaciones de pago reciben 200 para evitar reintentos y quedan registradas para conciliación manual.
- Point y `register-sale` siguen operativos por decisión del propietario; SEC-005 permanece abierto y no se considera contenido.
- Cualquier pago online recibido durante la contención debe reconciliarse manualmente.
- La reactivación del checkout no debe hacerse con un simple feature flag: requiere pedido y cálculo server-side, verificación del proveedor, constraints de idempotencia y pruebas de integración.

Decisión del 2026-12-02: SEC-005 queda abierto y el riesgo fue aceptado por el propietario porque Point es una operación diaria de ingresos y el actor ya requiere una cuenta autenticada con `sales.create`.

## Siguiente remediación acordada

1. SEC-021 ya está corregida en código y pendiente de despliegue.
2. SEC-005: verificar la orden Point en el servidor (orden, tenant, estado e importe) y hacer `register-sale` idempotente con constraint único.
3. SEC-004 y SEC-006: pedido, precios, verificación del proveedor e idempotencia del webhook antes de reactivar checkout online.
4. SEC-015: separar tipo/audience de JWT, fallar sin `JWT_SECRET` y revocar refresh tokens.
5. SEC-022: exigir contraseña actual salvo en cambio obligatorio.
6. SEC-023: reemplazar CORS reflejado por allowlist.
7. SEC-008 a SEC-010 y SEC-016 a SEC-020 según prioridad operativa.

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
| 2026-12-03 | SEC-021 (extras repetibles y errores en español) | `pnpm --filter @storehub/api exec vitest run src/__tests__/sale-price-enforcement.test.ts src/__tests__/tenant-authorization.test.ts src/__tests__/payment-containment.test.ts src/__tests__/public-info.test.ts` | 4 archivos y 25 pruebas pasan; cubren cantidad ×N, fusión de extras repetidos, límites 1–10, overrides y mensajes en español |
| 2026-12-03 | Todos los cambios del API y del frontend | `pnpm --filter @storehub/api test`, `pnpm --filter @storehub/api build`, `pnpm --filter @storehub/web test`, `pnpm --filter @storehub/web build` | API: 25 archivos y 303 pruebas pasan; web: 4 archivos y 24 pruebas pasan; builds correctos |

Limitaciones de esta verificación:

- El shell local usa Node 20.15.0, mientras el proyecto exige Node 22.23.4 o superior. Las pruebas y builds anteriores pasaron con esa advertencia; CI debe repetir la verificación con Node 22.
- `pnpm test` en la raíz queda bloqueado por la ausencia preexistente de `packages/schemas/tsconfig.json`. Las suites de API y web se ejecutaron directamente y pasaron.
- `pnpm lint` no ejecuta tareas porque los paquetes no definen scripts de lint. El build de Next.js sí completó sus comprobaciones de lint y tipos para web.
- La comprobación standalone `tsc --noEmit --incremental false` de web tiene un error preexistente por un `@ts-expect-error` innecesario en `src/lib/__tests__/api.test.ts`; no está relacionado con estos cambios. El build de producción de web pasa.
- No se ejecutó el workflow de Gitleaks, no se reescribió el historial, no se desplegó infraestructura o aplicación y no se hicieron pruebas contra staging o producción.

Al cerrar un hallazgo, añadir el comando o procedimiento usado, entorno, fecha y resultado. No adjuntar respuestas que contengan tokens, datos personales o información de conexión.
