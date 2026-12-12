# Canonical ThirdeyeAI agent role bindings

**Status:** Authorization foundation implemented; live principal bindings not provisioned.
**Source of role truth:** team/organization.json (12 canonical units).
**Runtime implementation:** src/agents/team-bindings.ts.
**Database migration:** opt-in and staging-only; disabled unless THIRDEYE_TEAM_ROLE_BINDINGS_ENABLED=true and THIRDEYE_TEAM_ROLE_BINDINGS_ENV=staging are both set; hosted staging additionally requires PREVIEW_DATABASE_URL; production may not fall back to PGlite.

## What is authoritative

The canonical team charter supplies each role ID, name, mandate, dispatch flag, and independent-verification flag. The database registry is synchronized from that file at migration time. No runtime role is inferred from a display name, prompt, agent slug, model, or caller-provided ID.

The twelve role IDs are:

| Canonical role ID | Responsibility |
|---|---|
| tdt_hermes | Intake, planning, dispatch, coordination and evidence-based acceptance |
| tdt_product | Requirements, scope and acceptance criteria |
| tdt_architect | Architecture, APIs, dependencies and integration decisions |
| tdt_backend | Backend, database, APIs and workflows |
| tdt_frontend | Dashboard, UX and frontend integration |
| tdt_blockchain | Wallets, payments, treasury and reconciliation |
| tdt_intelligence | Providers, ingestion, research and analytics |
| tdt_agent-engineer | Runtime, tool contracts, scheduling and execution accounting |
| tdt_qa | Independent testing and evidence |
| tdt_sentinel | Independent security and authority review |
| tdt_devops | CI/CD, infrastructure, monitoring and recovery |
| tdt_docs | Technical documentation and reports |

## Binding model

A binding joins exactly one canonical role to:
- one existing runtime row in the agents table;
- one dedicated, non-revoked API-scope key in the api_keys table;
- one owner account shared by the key and runtime agent.

The database enforces one role, runtime agent and API key per active binding. Replacing a binding requires explicit revocation followed by a separately audited rebind. A role with no active binding is unavailable; no fallback to name matching exists.

The role registry is populated from the charter only when both explicit staging flags are enabled. Hosted database initialization additionally requires `PREVIEW_DATABASE_URL`; a staging label paired with the ordinary `DATABASE_URL` is rejected. Production cannot fall back to PGlite. Local PGlite remains available for isolated tests. With the feature flag absent, the migration does not create or mutate any role-binding tables. **No live role-to-runtime/key bindings are seeded**, because this code change has no verified mapping of the twelve runtime agent row IDs and dedicated API-key row IDs. Provision those mappings only after checking the exact existing records in the intended staging database. Do not copy production identifiers or credentials into source control.

## Enforced operations in this foundation

- HERMES-only task assignment to a target role that already has an active binding in the same owner account.
- Role-bound task claiming; the task's account and canonical owner role must match the presented API key's binding.
- Task completion only by the exact role/runtime principal that claimed the task.
- Artifact reads only when the artifact belongs to a task assigned to and claimed by that role in the same account.
- Append-only binding/authorization events. Binding, assignment, claim, completion and revocation write their audit event in the same transaction as the corresponding state change; an audit failure rolls back the authority change.
- Revoked keys, inactive runtime agents, wrong key scope, owner mismatch, unbound roles and cross-role/cross-account access fail closed.

Existing legacy tasks remain unbound (user_id and owner_team_agent_id are nullable for compatibility). They cannot be claimed through the new team-scoped operations until HERMES explicitly assigns them. The legacy task APIs and artifact owner-read API are not silently promoted to inbound MCP authorization.

## Explicitly not enabled

- No inbound HTTP or MCP endpoint is exposed by this module.
- No unrestricted task creation, agent CRUD/run, repository write, wallet/financial operation, secret access, merge, deploy, production action or authority graduation is granted.
- QA and SENTINEL remain independent reviewers; their charter flags do not grant either role authority to accept its own work or approve a different SHA.
- HERMES remains an evidence coordinator, not a security or QA approver.

## Verification

The focused test file is tests/team-bindings.test.ts. Run:

```bash
npm test -- --test-name-pattern="canonical team-agent role bindings"
npx tsc --noEmit
```

The tests cover the twelve-role registry, owner-matched principal binding, HERMES-only assignment, role-specific claims, task-scoped artifact reads and exact-owner task completion. A green CI run is still required before this implementation is accepted.
