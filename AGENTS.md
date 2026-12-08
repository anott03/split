# AGENTS.md

## Project Shape
- Single-package `pnpm` app: Next.js 16 App Router + React 19, deployed to Cloudflare Workers by Alchemy v2 (`alchemy.run.ts`, `Cloudflare.Website.Nextjs`, which builds through OpenNext).
- Runtime data is Cloudflare D1 via Drizzle; the schema source of truth is `src/lib/schema.ts`.
- Main app flow: `src/app/page.tsx` resolves the Cloudflare Access user via `getCurrentUser()`, loads the active group/expenses/balances, and renders `src/components/dashboard.tsx`.
- Server mutations live in `src/lib/*-actions.ts` and must validate the current user (`requireCurrentUser`) plus group membership (`requireGroupMember`) before touching D1.

## Commands
- Install/use dependencies with `pnpm`; `pnpm-lock.yaml` is the lockfile.
- Dev server: `pnpm dev` runs `alchemy dev` (`next dev` in HMR mode with bindings proxied onto `getCloudflareContext()`, using the preview D1/Flagship lookups).
- Reliable local verification: `pnpm exec tsc --noEmit` and `pnpm build`.
- Plan/deploy: `pnpm plan` / `pnpm run deploy` (stage `prod`; bare `pnpm deploy` is pnpm's built-in workspace command, not the script), `pnpm plan:preview` / `pnpm deploy:preview` (stage `preview`), `pnpm plan:access` / `pnpm deploy:access` (stage `access`). Never deploy without explicit permission; run the matching plan first.
- Migrations: `pnpm db:generate` writes SQL into `drizzle/`. `drizzle/0000_baseline.sql` reflects the schema that already exists in the deployed databases.

## Current Tooling Gotchas
- `pnpm lint` is not a valid verification step right now: the script is `next lint`, which fails under this Next version by treating `lint` as a project directory.
- `pnpm exec eslint .` also currently fails with the checked-in flat config/Next ESLint config combination, so do not present lint as passing unless the config is fixed.
- There is no test runner or test script configured; do not invent one.

## Cloudflare / Alchemy Notes
- Stages: `prod` manages the `split` Worker and `split.twdl.us` domain; `preview` deploys a Worker Preview of `split`; `access` owns the Cloudflare Access application; `dev_*` (from `alchemy dev`) is local only. Other stage names throw.
- Deployed D1 databases and Flagship apps are bound with `.lookup(...)`: Alchemy never creates, migrates, updates, or deletes them. Do not convert them into managed resources; they hold production data.
- State lives in the Cloudflare state store (`Cloudflare.state()`); the first `plan`/`deploy` bootstraps an `alchemy-state-store` Worker in the account.
- The `split` Worker (prod and preview URLs) is gated by the `split` Access application, deployed by the `access` stage via `worker`/`preview_worker` destinations: "everyone" policy, one-time PIN IdP only (looked up, not managed). The app stages look the application up by name to bind `ACCESS_AUD`, so deploy `access` first. The `access` stage also owns `split-public-assets`, a path-scoped bypass app for the PWA files (`PUBLIC_ASSET_PATHS` in `alchemy.run.ts`) on `split.twdl.us`; keep that list limited to static files with no user data.
- Client components must call server actions through `runAction()` (`src/lib/run-action.ts`), which reloads the page into the Access login when the session has expired.
- The D1 binding is named `DB`; `src/lib/db.ts` lazily proxies Drizzle because bindings are only available in request scope on Workers.
- `cloudflare-env.d.ts` extends `CloudflareEnv` with `WebsiteEnv` inferred from `alchemy.run.ts`; add bindings there, not by hand. Runtime types come from `@cloudflare/workers-types`.

## Auth
- Identity comes from the Cloudflare Access JWT (`Cf-Access-Jwt-Assertion`), verified with `jose` against `ACCESS_TEAM_DOMAIN` (read by Alchemy from `.env`/process env at deploy time; not committed) and `ACCESS_AUD` in `src/lib/current-user.ts`. `ctx.access` is not usable: Workers with Static Assets run behind a router that does not forward it. Both are Effects: the page yields `getCurrentUser()`; server actions yield `requireCurrentUser`, which fails with `NotAuthenticated`.
- Users are matched to existing `user` rows by lowercased email, so pre-Access accounts keep their ids. Unknown emails create a `user` + `user_data` row only when the `sign-up-enabled` Flagship flag allows it.
- In local dev there is no Access edge; set `SPLIT_DEV_EMAIL` in `.env.local` to act as that user (only honored when `NODE_ENV=development`).
- Sign out is a link to `/cdn-cgi/access/logout`.
- The account dialog (`src/components/account-settings-dialog.tsx`, actions in `src/lib/account-actions.ts`) edits the user's name and starts email changes. It opens automatically for newly created users, whose default name is the email's local part.
- Email changes are verified through Access: `requestEmailChangeAction` stores `pending_email` with a 1-hour `pending_email_expires_at`. When someone signs in with an email that has no `user` row but matches an unexpired pending email, `getCurrentUser()` returns `pending-email-claim` and `src/components/email-claim.tsx` asks them to confirm before the account's `email` is switched. The signed-in email is never auto-applied without that confirmation.

## Telemetry
- Telemetry is owned by Cloudflare Workers Observability (Logs + Traces, enabled in `alchemy.run.ts`). `runEffect()` (`src/lib/telemetry.ts`) installs a tracer that mirrors Effect spans into `ctx.tracing`, so they nest with Cloudflare's automatic D1/fetch spans, plus a logger that writes structured objects to the console for Workers Logs. Never call `Effect.runPromise` directly in request code, or spans and structured logs are lost. `ctx.tracing` needs compatibility date >= 2026-07-28; it doesn't exist under `next dev`, where spans stay local.
- Server actions wrap their body in `runServerAction(name, effect)` (`src/lib/server-action.ts`), which creates the `action <name>` server span. Fail with `reject("message")` (or `decodeInput`/`requireGroupMember`) for user-facing errors: they become `{ ok: false, error }` and are not span errors. Any other failure is logged, marks the span as failed, and is rethrown.
- Run D1 calls through `query("operationName", () => db...)` (`src/lib/db.ts`) so each gets a `D1 <operation>` client span. Log domain events with `logEvent(message, attributes)`; annotate spans with `split.*` / `enduser.id` ids, never emails or expense descriptions.
- OTLP export is done by Cloudflare, not the Worker: when `OTEL_EXPORTER_OTLP_ENDPOINT` is set at deploy time (`.env`/process env), the `prod`/`preview` stages create `Cloudflare.Workers.ObservabilityDestination`s (`OtelTraces`, `OtelLogs`) and list them in the Worker's `observability.{traces,logs}.destinations`. `OTEL_EXPORTER_OTLP_HEADERS` (`k=v,k2=v2`, URL-encoded values) is optional and stored redacted on the destinations. Unset means traces and logs stay in the Cloudflare dashboard only. Cloudflare preflights the destination URL on create and every update, so the collector must answer a `POST` with 2xx.

## App Conventions
- Group selection is stored in the `split.active_group` HTTP-only cookie; use helpers in `src/lib/groups.ts` instead of duplicating cookie logic.
- People not on Split yet are placeholder `user` rows with `placeholder_group_id` set (scoped to one group, synthetic `@split.invalid` email). `listAllUsers()` excludes them. `assignPlaceholderAction` merges a placeholder's splits and payments into a real user, adds that user to the group, and deletes the placeholder.
- `GET /api/groups/[groupId]/export` (`src/app/api/groups/[groupId]/export/route.ts`, query in `src/lib/group-export.ts`) streams a group's transactions as CSV. It authenticates with the read-only `getExistingSignedInUser()` (never provisions accounts) and enforces membership inside the export query, so non-members get 404. Route handlers run their Effect through `runEffect()` inside a `server` span, like the page.
- Expenses and settlements share the `expense` table; settlements are rows with `kind === "settlement"` plus a single split row.
- UI uses shadcn/base-nova aliases from `components.json` (`@/components`, `@/components/ui`, `@/lib`, `@/hooks`) and Tailwind v4 imports in `src/app/globals.css`.
