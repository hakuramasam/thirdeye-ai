# WP-02 — Staging task-schema migration preparation

## Status

Prepared for review only. The parent staging branch remains unchanged. No production project was accessed.

- Neon project: `thirdeye-ai-cloudflare-staging` (`jolly-firefly-13887750`)
- Database: `thirdeye_staging`
- Parent staging branch: `br-bold-star-bf0awtz7`
- Repository baseline: `03d2b580e33260899068e7c404c04d04d698e11b`
- Current schema source: `src/db/schema.sql`
- Runtime bootstrap: `src/db/index.ts`

## Findings

The repository's canonical schema defines `public.agent_tasks`, including task identity, correlation/pipeline/stage, owner and status, parent linkage, attempt count, artifacts/result/error, lifecycle timestamps, lease token/expiry, and claim generation. It also defines two status/owner constraints plus lease, pipeline/status, and correlation indexes. `agent_tasks_queued_unowned` requires a `queued` row to have no owner. `agent_tasks_active_owned` requires `in_progress`, `review`, `completed`, and `failed` rows to have an owner; `blocked` and `cancelled` rows are not constrained by this CHECK (they may be owned or unowned).

The live staging database does not yet contain `public.agent_tasks`. Its `schema_migrations` table records only:

- `0001_core_schema`
- `0002_seed_model_catalog`
- `0003_agent_audit_append_only`

The runtime schema source and staging database therefore have a schema-version gap.

### Runtime bootstrap applies this schema out-of-band

`migrate()` in `src/db/index.ts` — called by the `bootstrap()` middleware in `src/app.ts` before any DB-backed request — executes the entire `SCHEMA_SQL` on every boot, and `src/db/schema.sql` already contains `CREATE TABLE IF NOT EXISTS agent_tasks`. That code path never writes to `schema_migrations`. Any staging Worker deploy built from the current `main` would therefore create `agent_tasks` on the parent staging branch automatically: without a ledger entry, without a checksum, and without any of the apply gates in this document. It would also make the gap above silently disappear while the staging ledger still records only `0001`–`0003`, so the missing `agent_tasks` finding must be re-read before every staging apply proposal, not assumed from this audit's date.

## Exact task-table migration candidate

The candidate below was executed successfully on a disposable child branch of staging and then discarded. It is intentionally not applied to the parent staging branch in this PR.

```sql
CREATE TABLE IF NOT EXISTS agent_tasks (
  id text PRIMARY KEY,
  correlation_id text NOT NULL,
  pipeline_id text,
  stage_id text,
  title text NOT NULL,
  instruction text NOT NULL,
  owner_agent_id text,
  status text NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued','in_progress','blocked','review','completed','failed','cancelled')),
  CONSTRAINT agent_tasks_queued_unowned
    CHECK (status <> 'queued' OR owner_agent_id IS NULL),
  CONSTRAINT agent_tasks_active_owned
    CHECK (status NOT IN ('in_progress','review','completed','failed') OR owner_agent_id IS NOT NULL),
  priority text,
  parent_task_id text REFERENCES agent_tasks(id),
  attempt integer NOT NULL DEFAULT 1 CHECK (attempt >= 1),
  artifacts jsonb NOT NULL DEFAULT '[]'::jsonb,
  result jsonb,
  error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz,
  started_at timestamptz,
  completed_at timestamptz,
  lease_token text,
  lease_expires_at timestamptz,
  claim_generation integer NOT NULL DEFAULT 0
);

ALTER TABLE agent_tasks ADD COLUMN IF NOT EXISTS lease_token text;
ALTER TABLE agent_tasks ADD COLUMN IF NOT EXISTS lease_expires_at timestamptz;
ALTER TABLE agent_tasks ADD COLUMN IF NOT EXISTS claim_generation integer NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_agent_tasks_lease_expiry
  ON agent_tasks(status, lease_expires_at);
CREATE INDEX IF NOT EXISTS idx_agent_tasks_pipeline_status
  ON agent_tasks(pipeline_id, status);
CREATE INDEX IF NOT EXISTS idx_agent_tasks_correlation
  ON agent_tasks(correlation_id);
```

## Disposable-branch validation evidence

- Migration DDL completed on temporary child branch `br-cool-wind-bfzgyfya`.
- Schema inspection confirmed the expected columns, indexes, and constraints.
- A disposable queued task was claimed once by `qa-probe`; a second conditional claim by `sentinel-probe` matched zero rows.
- Final row state was `in_progress`, owner `qa-probe`, claim generation `1`, with a lease token.
- This was a sequential conditional-claim check, not a simultaneous multi-connection race test.
- The temporary branch was explicitly discarded and deleted.
- A follow-up read-only check on parent branch `br-bold-star-bf0awtz7` confirmed `to_regclass('public.agent_tasks') IS NULL`; parent staging remains unchanged.

## Apply gate — not authorized by this PR

Before applying to parent staging:

1. Reconcile the repository migration convention with the existing `schema_migrations` ledger. The current code path bootstraps from `src/db/schemaText.ts` / `src/db/schema.sql`; the exact production migration runner and checksum convention must be verified rather than assumed.
2. Gate the runtime bootstrap out-of-band apply path. Until the ledger reconciliation lands, no staging Worker deploy may run a build whose schema text contains `agent_tasks`, because `migrate()` would create the table without a ledger entry (see the Finding above). Either deploy only a build predating the task-table schema, or land an explicit bootstrap apply switch so the table can be created exclusively through the reconciled migration path with owner approval.
3. Decide whether the new ledger entry should be `0004_agent_tasks` and calculate its checksum using the established convention.
4. Re-run migration and verification on a fresh disposable child branch from the current staging parent.
5. Validate all constraints, indexes, and idempotent re-application.
6. Add real multi-connection concurrent claim tests, invalid-transition tests, lease-expiry/recovery tests, and stale-token fencing tests.
7. Obtain independent QA and SENTINEL review on the exact final PR SHA.
8. Present the exact SQL, parent branch ID, migration checksum, expected data impact, and rollback/forward-repair plan for explicit owner approval before applying to parent staging.

No production migration, staging parent write, Worker deployment, credential change, agent activation, cron activation, or role-authority change is included.

## Unresolved role-binding question

This migration establishes durable task persistence only. It does not create or infer role-binding tables. The team roster and role ownership remain defined in repository configuration. Before designing role-binding persistence, inspect the actual runtime authorization path and determine whether canonical bindings are intentionally runtime configuration or must be durable database records. Do not add a speculative binding table.

## QA checklist

- [ ] SQL matches the canonical `agent_tasks` definition in `src/db/schema.sql`.
- [ ] Re-running the additive migration is safe.
- [ ] Constraints reject queued-owned and active-unowned rows (blocked and cancelled are not constrained by `agent_tasks_active_owned`).
- [ ] No staging Worker deploy can create `agent_tasks` through the runtime bootstrap before the ledger reconciliation lands.
- [ ] Parent task foreign key and all three indexes are present.
- [ ] Concurrent claims prove exactly one winner using separate PostgreSQL connections.
- [ ] Lease expiry, reclaim, generation increment, and stale-token rejection are covered.
- [ ] Parent staging remains unchanged until explicit approval.

## SENTINEL checklist

- [ ] Target is restricted to the named staging project/database/branch.
- [ ] The runtime bootstrap (`migrate()` via `src/app.ts`) cannot apply this migration out-of-band on the staging parent; the deploy path is gated per the apply gate.
- [ ] No production endpoint, credential, or connection string is used.
- [ ] No task/agent data is deleted or rewritten by the migration.
- [ ] Migration history and checksum are reconciled, not guessed.
- [ ] Owner, lease, and status constraints preserve task-scoped authority.
- [ ] No role-binding, cron, dispatch, billing, or deployment authority is widened.
- [ ] Review is bound to the exact final commit SHA.
