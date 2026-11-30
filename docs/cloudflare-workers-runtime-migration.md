# Cloudflare Workers API runtime migration (staging)

## Scope and safety

This branch introduces a separate Cloudflare Workers entry point for the existing Hono API. It targets only the isolated Neon project `thirdeye-ai-cloudflare-staging` through the existing Hyperdrive configuration `thirdeye-ai-staging-neon`.

It does not change the production Worker, production Neon project, Vercel deployment, production secrets, or production traffic.

The Worker deliberately starts with these gates closed:

- `STAGING_SCHEMA_READY=false`: no application API route is served until a reviewed staging migration has been applied.
- `STAGING_API_ENABLED=false`: no application API route is served until staging secrets and compatibility checks pass.
- Agent run and cron execution routes are blocked by the Worker adapter.
- Financial write routes are blocked by the Worker adapter.
- No production credentials or production database URL may be copied into this Worker.

## Runtime design

- `src/worker.ts` is the Cloudflare module entry point.
- Hyperdrive binding `STAGING_DB` supplies the isolated staging PostgreSQL connection to `node-postgres`.
- The Worker maps scalar Worker bindings/secrets into `process.env` before dynamically importing the existing Hono app. This is necessary because `src/lib/env.ts` currently evaluates configuration at module load.
- The Worker health endpoint runs a bounded `SELECT 1` through Hyperdrive and checks the production-strength session/master key requirements without exposing values.
- The database module skips automatic schema execution when `THIRDEYE_WORKER_RUNTIME=true`. This is intentional: the current `src/db/schema.sql` includes additive changes, seeds, trigger/function definitions, and a data-deleting catalog cleanup. Worker startup must never silently run that file.

## Required staging secrets

Set these as Cloudflare Worker secrets, not committed vars:

- `SESSION_SECRET`: unique random value, at least 32 characters.
- `MASTER_KEY`: unique random value, at least 32 characters and different from SESSION_SECRET.

Only add provider keys after the basic runtime is verified. Do not add an agent wallet private key, production provider keys, or payment credentials for this migration phase.

## Deploy and verify

Use the staging config only:

```sh
npx wrangler deploy --config wrangler.staging.jsonc
```

Verify:

- `GET /api/livez` returns staging and confirms agent execution/payment writes are off.
- `GET /api/healthz` reports a successful Hyperdrive SQL probe and valid secret configuration.
- `/api/*` remains fail-closed while either staging gate is false.
- Once schema and runtime checks are complete, enable only the reviewed read-only/API subset. Agent execution and financial writes remain blocked pending independent QA and SENTINEL approval on the same commit SHA.

## Compatibility blockers to resolve before enabling the full API

The current app has Node-specific dependencies and behaviors that need explicit Worker validation:

1. `src/lib/ssrf.ts` imports `node:dns/promises`, `node:http`, `node:https`, and `node:net` to perform DNS checks and pin outbound sockets. Do not replace this with an unpinned generic fetch. Agent/MCP/x402 execution stays disabled until a Worker-compatible egress design preserves equivalent protections.
2. `src/lib/env.ts` reads `process.env` at import time; the adapter populates it before importing the app. Validate this against the pinned Workers compatibility date and build output.
3. The app imports crypto, wallet, SIWE, MCP and provider packages. Validate bundle/runtime support individually; do not enable unsupported route groups.
4. Schema migration must be reviewed and applied separately to the empty staging database. Do not set `STAGING_SCHEMA_READY=true` merely because Hyperdrive connects.
5. Add Worker-specific tests for route gating, config refusal, database timeout, transaction behavior and API contract parity before widening the route surface.

## Exit criteria

A staging release is not considered migrated until the Worker build passes, the Hyperdrive probe succeeds from the deployed Worker, reviewed migrations are present, read-only API contract tests pass, and QA plus SENTINEL independently approve the exact same commit SHA. Production cutover is a separate approval.

## Versioned staging migrations

The staging Neon database `thirdeye-ai-cloudflare-staging` was initially empty and has now received these reviewed migrations, each in its own transaction:

| Version | File | Contents |
| --- | --- | --- |
| 0001 | `migrations/0001_core_schema.sql` | Additive tables, columns and indexes; 98 SQL statements including the migration ledger |
| 0002 | `migrations/0002_seed_model_catalog.sql` | Deterministic 12-row model catalogue upsert |
| 0003 | `migrations/0003_agent_audit_append_only.sql` | Append-only audit trigger and function |

The database records version, Git blob checksum and applied timestamp in `schema_migrations`. The legacy `src/db/schema.sql` is not executed at Worker startup. Its retired-catalogue DELETE was deliberately excluded; the seed is a separate versioned migration.

The staging API flags are now set to true, but the Worker has not yet been deployed with this branch. The Worker adapter's default-deny route gate permits only these GET/HEAD read-only routes after deployment:

- `/api/models/public`
- `/api/partner/capabilities`
- `/api/.well-known/agent-card.json`
- `/.well-known/agent-card.json`

All other API routes are denied, including agent execution, inference, cron and financial mutations. Keep those gates in place through the initial read-only validation.

## Deployment prerequisite: Workers Builds token

The Cloudflare GitHub repository connection is established for `hakuramasam/thirdeye-ai`, and the staging Worker tag is known. Cloudflare's current OAuth connection can manage the Worker and its secrets, but it cannot create/list user API tokens. A Workers Builds token must therefore be created once in the dashboard before the Git-backed build configuration can be registered.

In Cloudflare Dashboard:

1. Open **Workers & Pages** and select `thirdeye-ai-staging`.
2. Open **Settings → Builds → API token**.
3. Create a dedicated token named `thirdeye-ai-staging-build` (or select an existing dedicated token for this Worker).
4. Do not paste the token value into chat. Once created, tell the operator it is ready; the build-token UUID can be retrieved through the connected Cloudflare account and used to finish the staging-only build configuration.

The build configuration will watch only `feature/cloudflare-workers-api-runtime`, keep Previews disabled, and deploy only the `thirdeye-ai-staging` Worker.
