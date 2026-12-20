# Architecture — Whitelabel Store Management Platform

> Estado real verificado contra el código y el cluster el 2026-11-29. El diseño original (junio 2026)
> incluía piezas que no se construyeron (worker con BullMQ, RLS, Redis para sesiones y límites,
> dominios propios automáticos); están en la sección 11 y en `TECH_DEBT.md`. Si cambias la
> arquitectura, actualiza este archivo en el mismo commit.

## 1. Visión general

Sistema multi-tenant tipo whitelabel en un cluster k3s de un solo nodo (VPS Contabo). Un mismo
conjunto de servicios atiende a todas las tiendas; cada tienda se aísla por `tenant_id` en la base
de datos, filtrado **en el código de la aplicación** (no hay Row-Level Security).

```
                          Internet
                             │
                  ┌──────────▼──────────┐
                  │ Traefik (k3s)       │  externalTrafficPolicy=Local (IP real del cliente)
                  │ + cert-manager      │  Ingress por host: plataforma, staging, dominios propios
                  └──────────┬──────────┘
                ┌────────────┴────────────┐
          ┌─────▼─────┐             ┌─────▼─────┐
          │    web    │── SSR ─────►│    api    │──► Apple APNs, Google Wallet,
          │ (Next.js) │             │ (Fastify) │    Mercado Pago, Resend
          └───────────┘             └─────┬─────┘
                                ┌─────────┴─────────┐
                          ┌─────▼────┐        ┌─────▼────┐       ┌────────┐
                          │ Postgres │        │  Garage  │       │ Redis  │ desplegado pero
                          └──────────┘        └──────────┘       └────────┘ SIN USO (ver §11)
```

Ambientes: `staging` (despliegue automático en cada push a `main`) y `prod` (al crear un tag
`vX.Y.Z`). Cada uno tiene su namespace de app (`storehub-<amb>`) y de datos (`storehub-data-<amb>`).

---

## 2. Stack tecnológico

### Frontend (`apps/web`)
| Decisión | Tecnología | Nota |
|----------|-----------|------|
| Framework | **Next.js 14.2 (App Router)** | Salida `standalone`; SSR para tienda pública |
| Lenguaje | TypeScript | |
| Estilos | Tailwind CSS 3 | Theming por tenant con CSS variables |
| Componentes UI | Propios (sin shadcn/ui) | |
| Estado | Zustand (auth) | El carrito del POS vive en `localStorage` del navegador |
| Data fetching | TanStack Query 5 | |
| Formularios | React Hook Form + Zod | |
| Charts | Recharts | |
| QR | `qrcode` (generar), `jsqr` + `BarcodeDetector` (leer, `lib/qr-engine.ts`) | |

### Backend (`apps/api`)
| Decisión | Tecnología | Nota |
|----------|-----------|------|
| Runtime | **Node.js 22 LTS** | `node:22-alpine`; TypeScript se ejecuta con `tsx` |
| Framework | **Fastify 4** | `trustProxy` solo para la red de pods (`10.42.0.0/16`) |
| ORM | **Drizzle ORM** + `postgres` (postgres.js) | Migraciones SQL escritas a mano, registradas en `_journal.json` |
| Validación | Zod (`packages/schemas`, compartido con el web) | |
| Auth | JWT (`jose`) + bcrypt | access 1h, refresh 7d en cookie httpOnly |
| Archivos | Multipart; imágenes procesadas **en línea** con `sharp` (WebP 800px) | No hay cola |
| Almacenamiento | Cliente S3 (`minio` de npm), variables `STORAGE_*` | Archivos servidos a través del API (`/api/public/storage/*`); sin política de bucket |
| Límites de peticiones | `@fastify/rate-limit`, store **en memoria por pod** | Ver `lib/rate-limits.ts` y §11 |
| Correo | Resend (llamada directa) | |
| Wallet | `passkit-generator` (Apple), REST + JWT (Google) | Push en línea (`InlinePushDispatcher`) |

### Datos (`infra/applications/storehub/data-v2/index.ts`, StatefulSets propios, sin charts)
| Servicio | Imagen | Nota |
|----------|--------|------|
| BD principal | `postgres:17.12-bookworm` (oficial), servicio `postgres-v2` | Debe ser Debian/glibc: Alpine ordena el texto distinto. Extensión `unaccent` |
| Object storage | `dxflrs/garage:v2.5.0` (S3, un nodo), servicio `garage:9000` | Bucket `storehub`. La app usa variables `STORAGE_*` (S3 genérico) |
| Redis | `redis:7.4.12-bookworm` (oficial), servicio `redis-v2` | Desplegado; solo lo usa el límite de códigos de tarjeta no válidos por cajero (`lib/redis.ts`, D13 de lealtad). Los demás límites siguen en memoria (ARCH-3) |

Migrado desde los charts Bitnami (`bitnamilegacy`) el 2026-11-29 (TECH_DEBT SEC-2). PVC con retención Retain.

### Infraestructura
| Decisión | Tecnología | Nota |
|----------|-----------|------|
| Cluster | **k3s v1.34**, un nodo (Ubuntu 24.04) | Almacenamiento `local-path` |
| IaC | **Pulumi TypeScript** | Stacks `staging` y `prod`; config por stack en `Pulumi.<stack>.yaml` (nunca ramificar por nombre de stack) |
| Ingress | Traefik v3 (el que trae k3s) | Ajustes persistentes en `infra/infrastructure/traefik/helmchartconfig.yaml` |
| TLS | cert-manager + Let's Encrypt | |
| Imágenes | GHCR (`storehub-api`, `storehub-web`, `storehub-migrate`) | Build en GitHub Actions |
| Datos en cluster | StatefulSets declarados en Pulumi | `infra/applications/storehub/data-v2/index.ts` |
| Desarrollo local | Docker Compose (postgres 17.12, redis 7.4, garage, api, migrate, web), mismas imágenes que el cluster | No se usa Minikube |

### Monorepo
```
/
├── apps/
│   ├── web/                     # Next.js (admin, POS, tienda pública, lealtad)
│   └── api/                     # Fastify (REST)
├── packages/
│   ├── types/                   # Tipos compartidos
│   ├── schemas/                 # Schemas Zod compartidos (incl. normalizeMxPhone)
│   └── db/                      # Drizzle schema + migraciones SQL
├── infra/
│   ├── applications/storehub/   # Pulumi: namespaces, app (kubernetes/), datos (data-v2/)
│   └── infrastructure/          # cert-manager (Pulumi), traefik (HelmChartConfig, kubectl)
├── docker/                      # Dockerfiles: api, web, migrate
└── docker-compose.yml
```

Gestor: **pnpm workspaces** + **Turborepo**.

---

## 3. Multi-tenancy

### Resolución de tenant (`apps/api/src/middleware/tenant.ts`)
1. Header `x-tenant-slug` si viene (lo usa el SSR del web y las páginas `/t/:slug`).
2. Si no, subdominio del host sobre `PLATFORM_DOMAIN` (`x-forwarded-host` o `Host`).
3. Si no, `tenants.custom_domain = host`.
4. Si no, `DEFAULT_TENANT_SLUG` (en prod: `xalli`).
5. El tenant queda en `request.tenant`; si no existe → 404.

En el web, `middleware.ts` traduce un dominio propio a `/t/{slug}/...` con `NEXT_PUBLIC_DOMAIN_MAP`
(`xalli.top=xalli`), generado por Pulumi desde `storehub:customDomains`.

### Aislamiento de datos
- Las tablas de negocio tienen `tenant_id UUID NOT NULL`.
- **Cada query filtra por `request.tenant.id` en el código.** No hay políticas RLS en Postgres:
  un `where` olvidado expondría datos de otra tienda (TECH_DEBT ARCH-2).
- La app se conecta como `postgres` (superusuario).

### Dominios propios
Se dan de alta **a mano** en `storehub:customDomains` de `Pulumi.<stack>.yaml`
(`[{ "host": "xalli.top", "tenantSlug": "xalli" }]`). Pulumi crea el Ingress y cert-manager el
certificado; el cliente apunta su DNS a la IP del cluster. No hay flujo automático desde el panel.

### Add-ons por tenant
`tenants.config.modules` (p. ej. `loyalty`, `loyaltyMultiProgram`, `cashSessions`). Los add-ons
vendidos solo se activan desde `/platform` (llave de plataforma).

---

## 4. Modelo de datos

Fuente de verdad: `packages/db/src/schema.ts` (25 tablas). Núcleo: `tenants`, `users`, `roles`
(permisos JSONB), `categories`, `products`, modificadores, `sales` + `sale_items` +
`sale_approvals`, `cash_sessions`, `campaigns`, `documents`, `audit_log`, y el módulo de lealtad
(`loyalty_programs`, `loyalty_cards`, `loyalty_transactions`, `loyalty_campaigns`,
registros de Apple, tokens de recuperación). Ver `.kiro/specs/loyalty-wallet.md`.

---

## 5. API — prefijos de rutas

```
/health                         sondas del cluster (sin límite de peticiones)
/api/auth/*                     login, refresh, logout, change-password
/api/admin/*                    JWT + permisos: products, categories, inventory, modifiers, bulk,
                                sales, cash-session(s), point, analytics, campaigns, documents,
                                users, roles, profile, audit, settings, loyalty
/api/public/*                   sin auth, por tenant: info, products, categories, campaigns,
                                checkout, docs, storage, loyalty (registro, recuperación, pases)
/api/wallet/apple/*             web service de Apple Wallet (contrato fijo de Apple)
/api/platform/tenants           super-admin (llave de plataforma)
/api/webhooks/mercadopago       pagos
```

---

## 6. Infraestructura Kubernetes

### Namespaces
- `storehub-staging`, `storehub-prod`: api, web, job de migración.
- `storehub-data-staging`, `storehub-data-prod`: postgres-v2, garage, redis-v2.

### Recursos
```
api: Deployment + Service + HPA (prod 2-6, staging 1)
web: Deployment + Service + HPA (prod 2-6, staging 1-2)
migrate: Job por despliegue (drizzle-kit migrate; espera a Postgres)
```
Staging tiene el API en 1 réplica a propósito: el simulador de Point (`POINT_MOCK`) guarda órdenes
en memoria y falla con varios pods.

### Secrets y config
- Secret de la app: `DATABASE_URL`, `REDIS_URL`, `JWT_SECRET`, `STORAGE_ACCESS_KEY/SECRET_KEY`,
  certificados Apple, cuenta de servicio de Google, `RESEND_API_KEY`.
- ConfigMap: dominios, bucket, IDs de Wallet, `POINT_MOCK`, etc.
- Origen: `pulumi config` (valores secretos cifrados en el stack).

### Despliegue
Push a `main` → CI (tests, build de imágenes) → despliegue a staging. Tag `vX.Y.Z` → re-etiqueta
las imágenes y despliega prod. Prod solo se promueve con indicación explícita.

---

## 7. Autenticación y autorización

1. `POST /api/auth/login` → access token (1h) + refresh token (7d, cookie httpOnly).
2. Límite: solo cuentan los intentos fallidos: 10/15 min por cuenta y dirección IP, 50/15 min por cuenta desde cualquier IP, y 30/15 min por IP en total (ver `lib/rate-limits.ts`). La llave usa la tienda ya resuelta, nunca la cabecera cruda.
3. El middleware verifica el JWT y extrae `{ userId, tenantId, permissions[] }`.
4. Permisos en `roles.permissions` (JSONB). Ver `.kiro/steering/permissions.md`.

---

## 8. Theming por tenant

El layout lee la config del tenant en SSR e inyecta CSS variables (`--color-primary`, etc.) que
Tailwind usa como colores base.

---

## 9. Operaciones "lentas"

Todo corre **en línea dentro del API**: resize de imágenes con `sharp`, envío de correos, push a
Apple y PATCH a Google tras un escaneo o una campaña (con pausa configurable entre envíos:
`LOYALTY_PUSH_RATE_*`). Al arrancar, el API sincroniza las clases de Google Wallet.
No hay worker ni cola (TECH_DEBT ARCH-1).

---

## 10. Decisiones tomadas en la implementación

| Tema | Diseño original | Lo que se hizo |
|------|-----------------|----------------|
| Imágenes | Worker asíncrono | `sharp` en el API (rápido para 800px) |
| Servir PDFs/archivos | URLs prefirmadas de MinIO | Stream a través del API (no expone el almacenamiento) |
| Migraciones | generate+migrate | SQL a mano + `drizzle-kit migrate` en un Job |
| Límites de peticiones | Store en Redis | Store en memoria por pod |
| Sesiones | Redis | JWT sin estado |
| Aislamiento | RLS en Postgres | Filtros por `tenant_id` en el código |

---

## 11. Diseñado pero no construido (detalle en `TECH_DEBT.md`)

- **Worker + BullMQ** para jobs asíncronos (ARCH-1).
- **Redis**: desplegado desde el inicio por el plan original, pero ningún código lo usa
  (`ioredis` está en dependencias sin importarse). Uso propuesto: store compartido para los
  límites de peticiones entre pods (ARCH-3).
- **RLS** en Postgres (ARCH-2).
- **Dominios propios desde el panel** (hoy manual en Pulumi).
