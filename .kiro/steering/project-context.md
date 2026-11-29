# StoreHub — Project Context

## What is this project?
SaaS whitelabel multi-tenant platform for store management (POS, inventory, analytics, public storefront). Live in production.

## Architecture
- **Monorepo**: pnpm workspaces + Turborepo
- **Frontend**: Next.js 14 (App Router) in `apps/web/`
- **Backend**: Fastify API in `apps/api/`
- **Database**: Drizzle ORM + PostgreSQL in `packages/db/` (tenant isolation by `tenant_id` filters in app code; NO RLS — see TECH_DEBT ARCH-2)
- **Shared**: `packages/types/`, `packages/schemas/` (Zod)
- **Infrastructure**: Pulumi TypeScript in `infra/applications/storehub/`
- **Dockerfiles**: `docker/` (api, web, migrate)
- **CI**: GitHub Actions builds linux/amd64 images on push to main or tags `v*`

## Environments
| Env | URL | Namespaces | Notes |
|-----|-----|-----------|-------|
| **Prod** | `storehub.barreramelchorf.top` + `xalli.top` | `storehub-prod`, `storehub-data-prod` | Live traffic |
| **Staging** | `storehub-staging.barreramelchorf.top` | `storehub-staging`, `storehub-data-staging` | For testing |

- Cluster: k3s on `5.189.172.140`, kubectl context `default`
- Registry: `ghcr.io/barreramelchorf/storehub-*`
- Pulumi stacks: `cert-manager/support`, `storehub/prod`, `storehub/staging`
- **Current prod version**: see `storehub:version` in `infra/applications/storehub/Pulumi.prod.yaml`
- **Repo is PUBLIC** (unlimited GitHub Actions minutes)

## Deployment Flow

### How deploys work
**CI is the normal path for every deploy, infra included.** On push to `main` it runs the tests, builds the
images for linux/amd64 (the VPS; images built on the Mac are arm64 and crash on the cluster), and runs
`pulumi up` on staging. Tags `vX.Y.Z` re-tag the images and run `pulumi up` on prod. If Pulumi is not
installed or not logged in locally, just push: CI applies infra changes like any other change.

**Optional shortcut for infra-only changes** (`infra/`, `Pulumi.<stack>.yaml`, nothing in `apps/`,
`packages/`, `docker/`): run `pulumi up -s <stack>` from the Mac. It takes seconds instead of waiting for
CI to rebuild images whose code did not change. Use it when waiting matters (e.g. a maintenance window).
After applying locally, push with `[skip ci]` so CI does not rebuild and re-apply the same thing. If you
did NOT apply locally, push normally and let CI deploy.

| Change | Default | Optional shortcut |
|--------|---------|-------------------|
| App code (`apps/`, `packages/`, `docker/`) | push to `main` (CI builds + deploys staging) | — (images must be built by CI) |
| Infra only | push to `main` (CI deploys; ~5-8 min, it rebuilds images too) | `pulumi up` local + push `[skip ci]` |
| Docs only | push with `[skip ci]` | — |
| Promote to prod | tag `vX.Y.Z` (only on explicit "promueve a prod") | prod infra-only: `pulumi up -s prod` local, also only with explicit OK |

### Running Pulumi locally (optional shortcut, infra-only changes)
```bash
git pull --rebase origin main                 # REQUIRED: CI commits version bumps to the YAMLs
cd infra/applications/storehub
pulumi config get -s staging version          # must match the running image:
kubectl get deploy -n storehub-staging -o jsonpath='{.items[0].spec.template.spec.containers[0].image}'
pulumi preview -s staging --diff              # read it: only the intended resources may change
pulumi up -s staging --yes
git add -A && git commit -m "infra: ... [skip ci]" && git push origin main
```
- **If the YAML `version` is older than what runs, `pulumi up` rolls the app back to old images.**
  The preview shows it as unexpected `Deployment api/web update` + `Job db-migrate replace`: stop.
- Prod: same flow with `-s prod`; still needs the user's explicit OK (prod changes, tag or not).
- Pulumi does not set `replicas`: if a deployment was scaled to 0 (maintenance window), scale it back
  by hand after `pulumi up` (the HPA does not scale up from 0).

### Deploy app code to staging (automatic)
```bash
git add . && git commit -m "feat: description" && git pull --rebase origin main && git push origin main
# → CI builds images tagged with the short SHA → deploys staging → commits the YAML bump
```
Before pushing app code: `npx tsc --noEmit -p apps/api/tsconfig.json`, `pnpm --filter @storehub/web build`,
api and web tests.

### Promote to Prod
```bash
git tag vX.Y.Z <commit-with-successful-build> && git push origin vX.Y.Z
# → CI re-tags the existing images (no rebuild) → deploys prod
```

### Verify deployment
```bash
kubectl get pods -n storehub-staging  # or storehub-prod
kubectl logs -n storehub-staging -l app=storehub-api --tail=5
```

### If migration job gets stuck
```bash
kubectl delete jobs --all -n storehub-staging
# Then re-run the GitHub Action or push another commit
```

## Multi-Tenancy
- Tenants resolved by: subdomain, custom domain (DB lookup), `x-tenant-slug` header, or `DEFAULT_TENANT_SLUG` env
- Custom domains: configured in Pulumi YAML `customDomains` array → creates Ingress + cert-manager TLS
- Next.js middleware rewrites custom domain paths (`/admin/*` → `/t/:slug/admin/*` internally)
- JWT contains `tenantId` — all admin operations scoped to tenant from token

## Key Credentials
- **Prod admin (Xalli)**: username `admin` / `Xalli2024!` at `xalli.top/admin/login`
- **Staging admin**: username `admin` / `password123` at `storehub-staging.barreramelchorf.top/t/demo-cafe/admin/login`
- **Prod platform key**: `37959826a1b0bdb404fff0a5d08d270fc5531f7e617479a4`
- **Staging platform key**: `0015b865c1f407686f34f72485e8952cb59631541f1e0e78`

## Deployment Process

### Deploy to Staging
```bash
cd /Users/fernando/Code/storehub

# 1. Commit and push changes
git add . && git commit -m "feat: description" && git push origin main

# 2. Create version tag (triggers GitHub Action to build images)
git tag vX.Y.Z && git push origin vX.Y.Z

# 3. Wait ~4 minutes for GitHub Action to build (check: gh run list --limit 1)

# 4. Deploy to staging
cd infra/applications/storehub
pulumi stack select staging
pulumi config set version vX.Y.Z
pulumi config set migrationsVersion vX.Y.Z
pulumi up --yes --skip-preview
```

### Promote to Prod (after staging verification)
```bash
cd infra/applications/storehub
pulumi stack select prod
pulumi config set version vX.Y.Z
pulumi config set migrationsVersion vX.Y.Z
pulumi up --yes --skip-preview
```

### Verify deployment
```bash
kubectl get pods -n storehub-staging  # or storehub-prod
kubectl logs -n storehub-staging -l app=storehub-api --tail=5
```

### If migration job gets stuck
```bash
kubectl delete jobs --all -n storehub-staging
pulumi up --yes --skip-preview
```

### If pulumi gets stuck with "Another update in progress"
```bash
pulumi cancel && pulumi up --yes --skip-preview
```

## Development Rules
- **Never make manual DB changes** — all schema changes must be in Drizzle migrations
- **Verify code compiles** before pushing (`npx tsc --noEmit`)
- **Test against staging**, not prod
- **All changes must eventually reach prod** — nothing hardcoded per environment
- **Resources/config are in Pulumi YAML** — not in TypeScript code
- **Never branch on stack name in infra code** (`pulumi.getStack() === "prod"`, `=== "staging"`, etc.). Per-environment behavior must be a config value read from the stack's `Pulumi.<stack>.yaml` with a sensible default in code (e.g. `config.getBoolean("pointMock") ?? false`). This keeps new stacks (qa, dev, review apps) working by adding a YAML only — zero code changes. Using `getStack()` purely for **naming** resources (e.g. `storehub-${stack}` namespaces, per-stack secret names) is fine.
- **Seed must be idempotent** — safe to run multiple times
- Dockerfiles use `node:22-alpine`, tsx for runtime (API), standalone for web
- `imagePullPolicy: Always` on all deployments

## Pending Work (see TECH_DEBT.md for full list)
- Rol "Almacenista" (inventory.restock permission — only add stock, audited)
- `CREATE EXTENSION unaccent` must be in migrations (currently only in prod manually)
- Pre-compile TypeScript API (esbuild bundle to eliminate CPU spike)
- GitHub Actions CD: auto `pulumi up` on tag push
- Vault for secrets management
