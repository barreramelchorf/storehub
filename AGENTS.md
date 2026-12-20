# AGENTS.md — instructions for coding agents working on StoreHub

Read this file before any work. It applies to every agent (Kimi Code, Codex, Cursor, Kiro, …).
Details live in the files referenced at the end; this file has the rules that are easy to break.

## What StoreHub is

Multi-tenant SaaS for small stores: POS, inventory, cash sessions, analytics, public storefront and a
loyalty program with Apple Wallet / Google Wallet passes. **It is live in production with real money.**

- Monorepo: pnpm + Turborepo. API: Fastify 4 (`apps/api`). Web: Next.js 14 (`apps/web`).
  DB: Drizzle + PostgreSQL 17 (`packages/db`). Shared Zod schemas: `packages/schemas`.
  Infra: Pulumi TypeScript (`infra/applications/storehub`) on a single-node k3s cluster.
- Environments: **staging** (auto-deploys on push to `main`) and **production** (tag `vX.Y.Z`).
- Tenant isolation is done in application code (`tenant_id` filters + the tenant check in
  `authenticate()`); there is no RLS yet (SEC-010).

### Two products: POS and Loyalty

StoreHub sells **two separate products**: **POS** (point of sale, inventory, cash sessions, sales) and
**Loyalty** (Wallet cards, scanner, campaigns, notices). A store can contract one or both.

- The **integration** (a loyalty card added to a sale, the prize as a $0 product, the stamp at checkout,
  approvals of backdated or deleted sales, anything in `lib/loyalty/pos*.ts` or `routes/pos-loyalty.ts`)
  exists **only when the store has both**.
- Loyalty alone works with its own scanner (Lealtad → Escáner, on a phone or a computer) and its own panel.
- Work, copy, demos, screenshots and docs about Loyalty **must not assume or show POS features**, and the other
  way around. For every feature ask: "does this need POS?" If yes, it belongs to the integration and must be
  labelled as such (or left out).
- Current focus (2026-12): **Loyalty alone**.

## Production facts you must not break

These come from real production data (verify numbers again if they matter to your change). If your change
touches these flows, say so explicitly.

- **Point (Mercado Pago terminal) is used every day** by the main tenant (Xalli): dozens of card sales
  per month go through `/api/admin/point/*`. Never disable, contain or gate Point without the owner's
  explicit decision.
- **About 40% of Point sales include a tip.** Campaign discounts are a supported feature: no production
  tenant has one configured today (checked 2026-12-04), but stores can create them at any time. Every
  payment path (cash, card, Point with and without the tip reminder, with and without campaigns) must
  charge and register **the same total**.
- **A Point charge is final once the terminal approves it.** After that, the server must never reject the
  sale for reasons the customer can't fix (stock, a product or extra deactivated mid-sale, a price change):
  register it and log the discrepancy. Any error shown after a Point charge must say the payment went
  through and must not tell the cashier to charge again.
- **Online checkout (Mercado Pago Checkout Pro) is not used in production** and is contained
  (SEC-004/006). Don't re-enable it without the agreed rebuild.
- **Loyalty passes are installed on customers' phones.** Changing what a pass contains can trigger
  lock-screen notifications to every customer on the next re-issue. Never add a pass field with a
  placeholder value (a "—" once reached real iPhones).
- Images that Google Wallet downloads are content-addressed files in object storage
  (`apps/api/src/lib/loyalty/wallet-assets.ts`), because of version skew during rolling deploys. Keep it.
- The database holds real customer data (names, emails, phones, birthdays). Never put it in the repo,
  in logs, or in tests. Customer exports live outside the repo.

## Hard rules

0. **Start from the latest `main`:** `git pull --rebase --autostash origin main` before you start and
   before you hand off; resolve conflicts yourself. Migrations are numbered in order: check the last
   file in `packages/db/migrations/` before creating one.
1. **Do not commit or push.** Leave changes in the working tree. A reviewer verifies and deploys.
   One finding / feature per batch, so each can be reviewed and deployed alone.
2. **Never apply anything to the servers** (kubectl, pulumi up, ssh, DB writes). Propose a plan instead.
3. **User-facing text is Spanish** (UI, API error messages shown to users, emails, notifications),
   written for a cashier or a customer, not a developer. Logs and code comments can be English.
4. **Migrations:** hand-written, idempotent SQL in `packages/db/migrations/NNNN_name.sql`, registered by
   hand in `packages/db/migrations/meta/_journal.json`. Do not use `drizzle-kit generate`. Before adding a
   constraint (unique, not null, FK), state the query that proves production data satisfies it.
   Never change a schema by hand in any environment (staging or production): every index, column, type or
   constraint goes through a migration. Before promoting to production run `node scripts/schema-drift.mjs prod`
   (and `staging` after a deploy there); it compares the schema the migrations build against the live one, read
   only, and exits 1 on any difference. Migrations pending to deploy show up as "FALTA en la base"; anything else
   must be explained or fixed with a migration before promoting.
5. **Infra:** never branch on the stack name (`getStack() === "prod"`). Per-environment behavior is a
   config value in `Pulumi.<stack>.yaml` with a default in code.
6. **No secrets anywhere in the repo** (code, docs, tests, fixtures, commit messages): no tokens, keys,
   passwords, IPs or access runbooks. Use obvious fakes in tests. Gitleaks runs in CI (`.gitleaks.toml`).
7. **Use the same toolchain as CI:** Node 22 (`engines` in `package.json`), pnpm 9.15.4, and the tool
   versions pinned in `.github/workflows/*`. If you test with another version, say so.
8. Do not refactor or add features beyond the request. Recommend them instead.

## Definition of done (include this in every hand-off)

- **All call sites:** you searched for every caller/consumer of what you changed (API routes, POS,
  public store, Point, tickets, analytics, scripts) and listed them. Changing one payment or price path
  means checking all of them.
- **End-to-end flow traced:** UI → API → DB → external provider (Mercado Pago, Apple, Google, Resend).
- **Tests that cross paths, not only the happy path:** e.g. "for every way to charge, amount charged ==
  amount registered". Tests for the failure and retry cases. Mocks must not be shaped to match the code.
- **Checks run and passing:** `npx tsc --noEmit -p apps/api/tsconfig.json`, `pnpm --filter @storehub/api test`,
  `pnpm --filter @storehub/web test`, `pnpm --filter @storehub/web build`; infra: `npx tsc --noEmit` in `infra/`.
- **Tested end to end in Docker Compose, with evidence.** Unit tests are not enough. Run the stack with
  `docker compose` (migrations applied, `POINT_MOCK=true` for Point), exercise the change with real HTTP
  calls (and a headless browser for UI changes), and paste the commands and the key outputs in the
  hand-off. Cover the failure cases, not only the happy path. Create test data with `@loyalty-test.invalid`
  emails and delete it afterwards. What Compose cannot cover (real Apple/Google Wallet, real Mercado Pago)
  must be listed as not verified. Never test against staging or production.
- **Tested in a real browser when the web can be affected.** API e2e tests alone are not enough: on
  2026-12-04 a security fix (cache cleared on identity change, SEC-001) passed every API test and left the
  admin dashboard stuck on "Cargando..." after any page reload with an open session. A browser pass is
  required whenever the change touches `apps/web`, authentication, sessions/tokens, permissions, caching,
  or the shape of an API response the web reads. Run it against the **production web image**
  (`docker compose -f docker-compose.yml -f docker-compose.prod-image.yml up --build -d`; `next dev` behaves
  differently, e.g. fetch caching) with the browser suite in `apps/web/e2e-browser` (`pnpm e2e:browser`).
  Minimum cases: log in; open every menu section; **reload each section with the session open** and check it
  does not stay on "Cargando..."; log out and log in as another user (no data from the first user, also with
  a slow API response); a cashier only sees what its permissions allow; plus the screens your change touches.
  Paste the results in the hand-off. Until the suite exists, a headless script with the same cases and its
  output is acceptable.
- **Assumptions about production:** a short list of what your change assumes about real data or usage
  (e.g. "no duplicate Point orders", "terminal never charges more than the total"), so the reviewer can
  verify it against production.
- **What was verified and what was not**, honestly (e.g. "not tested in a browser", "not tested with a
  real terminal").
- **`SECURITY.md` updated** if the change relates to a finding.

## Where to read more

- `SECURITY.md` — security findings, status, agreed order of remediation, owner actions.
- `.kiro/steering/project-context.md` — architecture, environments, deploy flow.
- `.kiro/steering/permissions.md` — roles and permissions.
- `.kiro/HANDOFF.md` — current state and recent changes (read the top section first).
- `TECH_DEBT.md` — known debt and pending work.
