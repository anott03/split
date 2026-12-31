# Split

Split is a self-hosted expense-sharing app — keep track of shared expenses within a group, see who owes whom, and settle up. Think a lightweight Splitwise you run yourself.

Features:

- **Groups** — create a group, invite members, and switch between multiple groups
- **Expenses** — log expenses paid by one member and split among others
- **Settlements** — record payments between members (stored alongside expenses)
- **CSV export** — download all transactions for the active group from its gear menu (**Group settings → Export CSV**)
- **Balances** — simplified debts computed from expenses and settlements, so you always know who owes whom

The CSV includes one `expense` or `settlement` row per transaction, with the payer and total in USD. Related `expense_split` and `settlement_recipient` rows share the transaction ID and show each participant’s amount. Sum only the transaction rows if you want totals without counting splits twice. Dates are in UTC. Only current group members can export.

## Architecture

Split runs on Cloudflare:

- **Next.js 16 (App Router) + React 19** — the main page is a server component that resolves the signed-in user, loads the active group's expenses and balances, and renders the dashboard. Client components handle dialogs, forms, and tables.
- **Cloudflare Workers** — deployed with [Alchemy](https://alchemy.run) (`Cloudflare.Website.Nextjs`, built through OpenNext), with a service binding for caching and image optimization.
- **Cloudflare D1 and Durable Objects** — D1 holds user accounts and the group directory. Each group's SQLite-backed `GroupLedger` Durable Object owns membership, transactions, splits, and history. Legacy D1 transactions are imported on a group's first ledger access.
- **Cloudflare Access** — authentication happens at the edge (one-time PIN). The app verifies the `Cf-Access-Jwt-Assertion` JWT and maps its email to a `user` row (`src/lib/current-user.ts`). The Access application is deployed by the `access` Alchemy stage.
- **Feature flags** — creating a `user` row for a never-seen email is gated behind a Cloudflare Flagship boolean flag (`sign-up-enabled`, `FLAGS` binding in `alchemy.run.ts`); see `src/lib/flags.ts`.
- **Effect** — server-side data access (`src/lib/expenses.ts`, `src/lib/groups.ts`) and mutations (`src/lib/*-actions.ts`) use `Effect` for typed, composable error handling. All mutations validate the current user and group membership before touching the database.
- **Telemetry** — Cloudflare Workers Logs + Traces. Effect spans (one per server action, page render, API route, and D1 query) are mirrored into Workers Traces alongside Cloudflare's automatic spans, and logs are structured. Cloudflare can optionally export both to an OTLP collector; see [Telemetry](#telemetry).
- **Tailwind v4 + shadcn/ui (base-nova)** — component styling, with `lucide-react` icons and `sonner` toasts.

### Data model

The directory maps `user → groupMember → group`. Within each group ledger, an `expense` has `expenseSplit` rows per participant. Settlements are transactions with `kind === "settlement"` and a single split.

## Development

Infrastructure is managed by [Alchemy](https://alchemy.run) in `alchemy.run.ts`.

```sh
pnpm install
pnpm dev        # alchemy dev: next dev with the preview D1/Flagship bindings
```

There is no Cloudflare Access edge locally. Set `SPLIT_DEV_EMAIL` in
`.env.local` to act as that user. Deploys read `ACCESS_TEAM_DOMAIN`
(`https://<team>.cloudflareaccess.com`) from `.env` or the process environment.

Type checking and building:

```sh
pnpm exec tsc --noEmit
pnpm build
```

Schema changes: edit `src/lib/schema.ts`, then generate and commit a migration:

```sh
pnpm db:generate
```

The D1 databases (`split`, `split-preview`) are bound by lookup and are never
migrated by Alchemy. Apply each new migration file deliberately, preview first:

```sh
pnpm exec wrangler d1 execute split-preview --remote --file drizzle/<migration>.sql
pnpm exec wrangler d1 execute split --remote --file drizzle/<migration>.sql
```

D1 does not record migrations applied this way.

Deploy to Cloudflare:

```sh
pnpm plan              # alchemy plan --stage prod
pnpm run deploy        # alchemy deploy --stage prod (`pnpm deploy` is a pnpm builtin)
pnpm plan:preview      # alchemy plan --stage preview
pnpm deploy:preview    # alchemy deploy --stage preview (Worker Preview of `split`)
pnpm plan:access       # alchemy plan --stage access
pnpm deploy:access     # alchemy deploy --stage access (Cloudflare Access application)
```

Deploy the `access` stage before the app stages: they look up the Access
application to bind its audience tag.

## Hosted MCP prototype

The opt-in `mcp-preview` stage hosts a separate `split-mcp-preview` Worker at
`https://split-mcp-preview.<workers.dev-subdomain>.workers.dev/mcp`. It serves
stateless [Streamable HTTP](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports)
with JSON responses and the `2025-11-25` MCP handshake. It binds to the existing
preview D1 database for accounts and group discovery, and to the preview
`GroupLedger` namespace for authoritative membership checks and transaction
reads. The MCP stage does not manage those resources.

The pilot supports one existing non-placeholder Split preview account. Configure
an MCP client that supports remote HTTP with a custom `Authorization: Bearer
<token>` header. The Worker checks credentials on every request, rejects browser
origins, and does not use Split's website login. A dedicated Cloudflare Access
application with Managed OAuth is a candidate for per-user sign-in. OAuth-only
clients cannot connect to this pilot.

| Tool | Inputs | Result |
| --- | --- | --- |
| `list_groups` | `limit` (1–25), `offset` | Group IDs and names; pass `nextOffset` to continue, even if a page is empty after filtering stale directory entries. |
| `list_transactions` | `groupId`, `limit` (1–100), `before` | Expenses and settlements with signed USD cents, UTC dates, and payer names. Pass `nextBefore` to continue. Only current group members can read a page. |

Both tools default to 25 items and expose no account email fields. Pages reflect
current data; edits or directory changes can affect subsequent pages.

To enable the pilot, apply the preview D1 migrations and deploy the website's
`preview` stage from this revision first, so its `GroupLedger` Worker has the
read RPCs. Enable your account's `workers.dev` subdomain, then set the pilot
account's `user.id` from `split-preview` and generate a dedicated secret:

```sh
export SPLIT_MCP_USER_ID='<existing preview user.id>'
export SPLIT_MCP_TOKEN="$(openssl rand -hex 32)"
pnpm plan:mcp-preview
pnpm deploy:mcp-preview
```

The stage prints the endpoint URL. Store the generated token securely for the
client; to revoke it, redeploy with a new token. As with the website, the
underlying bindings permit writes: the read-only boundary is the MCP tool
surface. A first ledger read can trigger the existing lazy import.

Run `pnpm exec tsx scripts/verify-mcp.ts` to exercise the MCP client, Worker,
and ledger locally with disposable data.

## Telemetry

Traces and logs are recorded by Cloudflare Workers Observability and are
visible in the Cloudflare dashboard. To also export them to an OpenTelemetry
collector, set these in `.env` (or the process environment) before
`pnpm run deploy` / `pnpm deploy:preview`:

```sh
OTEL_EXPORTER_OTLP_ENDPOINT=https://otel-collector.example.com   # /v1/traces and /v1/logs are appended
OTEL_EXPORTER_OTLP_HEADERS=authorization=Bearer%20<token>         # optional
```

Alchemy then creates Workers Observability destinations for traces and logs
and attaches them to the Worker; Cloudflare pushes the data. The collector
must accept a `POST` with a 2xx response, since Cloudflare checks the URL when
the destination is created or updated. Unset the endpoint to stop exporting.

Under `alchemy dev` (`next dev`) there is no Workers tracing runtime, so spans
are not recorded; logs go to the terminal.
