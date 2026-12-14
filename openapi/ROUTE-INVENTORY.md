# ThirdeyeAI API route inventory — THIRDEYE-SCALAR-01

**Source of truth inspected:** `src/app.ts` on `main` / `feat/thirdeye-scalar-01`.  
**Purpose:** Contract scoping only. This is not a complete operation-by-operation authorization audit.

## Route registration order

The Hono application registers these modules in `src/app.ts`:

| Module | Registration | Initial classification | Contract disposition |
| --- | --- | --- | --- |
| Inline probes | `/api/livez`, `/api/healthz` | Public operational probes | Excluded from public inference spec; document separately after response review. |
| `auth.ts` | `registerAuthRoutes` | Public auth bootstrap + session-protected operations | Defer until SIWE/session and rate-limit behavior are fully mapped. |
| `keys.ts` | `registerKeysRoutes` | Session-protected API-key management | Defer; key creation/revocation is security-sensitive. |
| `credits.ts` | `registerCreditsRoutes` | Account/ledger operations | Defer; financial contract requires separate review. |
| `redeem.ts` | `registerRedeemRoutes` | Redemption/payment operations | Defer; financial contract requires separate review. |
| `admin.ts` | `registerAdminRoutes` | Privileged admin operations | Internal only; never publish in public API docs or MCP. |
| `paragraph.ts` | `registerParagraphRoutes` | Product-specific integration | Defer pending full route/auth audit. |
| `artifacts.ts` | `registerArtifactsRoutes` | Session-authenticated, owner-scoped artifact reads | Candidate for a future internal contract; not exposed through MCP yet. |
| `antseed.ts` | `registerAntseedRoutes` | Integration/relay operations | Defer pending route/auth audit. |
| `telegram.ts` | `registerTelegramRoutes` | Bot/webhook operations | Internal integration; defer. |
| `stats.ts` | `registerStatsRoutes` | Mixed: authenticated personal stats and public aggregate stats | Split by operation after response/data sensitivity review. |
| `partner.ts` | `registerPartnerRoutes` | Partner-facing capability and integration routes | Review individually before public contract inclusion. |
| `discovery.ts` | `registerDiscoveryRoutes` | Public discovery surfaces | Candidate; defer until exact operation schemas and cache policy are audited. |
| `profit.ts` | `registerProfitRoutes` | Financial/accounting data | Defer; do not expose in MCP. |
| `feedback.ts` | `registerFeedbackRoutes` | Public intake | Candidate after validation/rate-limit review. |
| `public.ts` | `registerPublicRoutes` | Public read-only pages | Docs/metadata, not inference API. |
| `agentApi.ts` | `registerAgentApiRoutes` | Agent identity lifecycle; mixed bearer/session and public directory | Defer until each operation's auth mode and key issuance/revocation semantics are documented. |
| `playground.ts` | `registerPlaygroundRoutes` | Playground operations | Defer pending full route/auth audit. |
| `agents.ts` | `registerAgentsRoutes` | User-owned agent CRUD, run, history | Sensitive; owner-scoped session operations. Not exposed through MCP. |
| `agents.ts` | `registerCronRoute` | Cron trigger | Privileged operational route; never expose through public docs or MCP. |
| `inngest.ts` | `registerInngestRoutes` | Background job integration | Internal integration; defer. |
| `v1.ts` | `registerV1Routes` | Public versioned inference API, API-key authenticated | Initial public contract includes only models and chat completions. |

## Operations included in initial public OpenAPI contract

Verified directly in `src/routes/v1.ts`:

- `GET /api/v1/models` — guarded by `apiKeyAuth()`; returns enabled model catalogue with provider and pricing metadata.
- `POST /api/v1/chat/completions` — guarded by `apiKeyAuth()`; requires `model` and `messages`; supports streaming; enforces rate limits, key budgets, balance/allowance checks, and records usage.

The contract is intentionally conservative. Request fields remain extensible because the handler forwards an OpenAI-compatible body to providers. The response documents the observed non-streaming shape and the SSE media type without claiming a complete provider-specific schema.

## Agent route observations

- `/api/v1/agents/register` resolves a signed-in session or bearer API key, creates an agent identity, and issues an API key shown once.
- `/api/v1/agents/me` and its PATCH/DELETE variants require an agent-identity key; deletion retires the identity and revokes its keys.
- `/api/v1/agents/directory` is public and returns active directory listings.
- `/api/agents` CRUD/run surfaces use `requireUser`; ownership is checked when loading an agent.
- `/api/artifacts` reads require a session and are owner-scoped.
- `/api/cron/agents` is a privileged cron trigger and is explicitly excluded.

These are observations from source inspection, not authorization approval for MCP exposure. In particular, existing user-facing agent CRUD/run endpoints are not a substitute for task-scoped HERMES/QA/SENTINEL permissions.

## Known contract gaps / next checks

1. Complete an operation-by-operation inventory for every registered module, including middleware, response codes, schemas, and role requirements.
2. Verify public stats/discovery/partner routes do not expose sensitive or tenant-scoped data.
3. Inspect all agent runtime/task/artifact persistence modules and tests before designing inbound MCP tools.
4. Do not invent endpoints such as task assignment, HERMES delegation, QA submission, or SENTINEL review. Add them only if an implementation exists and passes authorization tests.
5. Remove stale Vercel-specific deployment references only in a separately scoped cleanup; this Scalar work must not change deployment infrastructure.
