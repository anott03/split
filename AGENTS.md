# AGENTS.md

## Project Shape
- Single-package `pnpm` app: Next.js 16 App Router + React 19, deployed to Cloudflare Workers by Alchemy v2 (`alchemy.run.ts`, `Cloudflare.Website.Nextjs`, which builds through OpenNext).
- Runtime data is Cloudflare D1 via Drizzle; the schema source of truth is `src/lib/schema.ts`.
- Main app flow: `src/app/page.tsx` validates the Better Auth session, loads the active group/expenses/balances, and renders `src/components/dashboard.tsx`.
- Server mutations live in `src/lib/*-actions.ts` and must validate session plus group membership before touching D1.

## Commands
- Install/use dependencies with `pnpm`; `pnpm-lock.yaml` is the lockfile.
- Dev server: `pnpm dev` runs `alchemy dev` (`next dev` in HMR mode with bindings proxied onto `getCloudflareContext()`, using the preview D1/Flagship lookups).
- Reliable local verification: `pnpm exec tsc --noEmit` and `pnpm build`.
- Plan/deploy: `pnpm plan` / `pnpm deploy` (stage `prod`), `pnpm plan:preview` / `pnpm deploy:preview` (stage `preview`). Never deploy without explicit permission; run the matching plan first.
- Migrations: `pnpm db:generate` writes SQL into `drizzle/`. `drizzle/0000_baseline.sql` reflects the schema that already exists in the deployed databases.

## Current Tooling Gotchas
- `pnpm lint` is not a valid verification step right now: the script is `next lint`, which fails under this Next version by treating `lint` as a project directory.
- `pnpm exec eslint .` also currently fails with the checked-in flat config/Next ESLint config combination, so do not present lint as passing unless the config is fixed.
- There is no test runner or test script configured; do not invent one.

## Cloudflare / Alchemy Notes
- Stages: `prod` adopts the existing `split` Worker and `split.twdl.us` domain; `preview` deploys a Worker Preview of `split`; `dev_*` (from `alchemy dev`) is local only. Other stage names throw.
- Deployed D1 databases and Flagship apps are bound with `.lookup(...)`: Alchemy never creates, migrates, updates, or deletes them. Do not convert them into managed resources; they hold production data.
- State lives in the Cloudflare state store (`Cloudflare.state()`); the first `plan`/`deploy` bootstraps an `alchemy-state-store` Worker in the account.
- `BETTER_AUTH_SECRET` is a Worker secret set outside Alchemy (`wrangler secret put`); Alchemy preserves secrets it did not upload.
- The D1 binding is named `DB`; `src/lib/db.ts` lazily proxies Drizzle because bindings are only available in request scope on Workers.
- `cloudflare-env.d.ts` extends `CloudflareEnv` with `WebsiteEnv` inferred from `alchemy.run.ts`; add bindings there, not by hand. Runtime types come from `@cloudflare/workers-types`.

## Next/Auth Quirks
- Keep `src/middleware.ts` as `middleware.ts` with `runtime: "experimental-edge"`. The comments document an OpenNext/Next 16 workaround; renaming it to `proxy.ts` breaks Cloudflare edge runtime support.
- Middleware only checks for the Better Auth session cookie as a fast gate. Server components and route handlers must still call `auth.api.getSession()` for real authorization.
- Auth routes are in `src/app/api/auth/[...all]/route.ts`; Better Auth is configured in `src/lib/auth.ts` with the Drizzle adapter.

## App Conventions
- Group selection is stored in the `split.active_group` HTTP-only cookie; use helpers in `src/lib/groups.ts` instead of duplicating cookie logic.
- Expenses and settlements share the `expense` table; settlements are rows with `kind === "settlement"` plus a single split row.
- UI uses shadcn/base-nova aliases from `components.json` (`@/components`, `@/components/ui`, `@/lib`, `@/hooks`) and Tailwind v4 imports in `src/app/globals.css`.
