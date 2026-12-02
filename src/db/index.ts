import { env } from '../lib/env.js'
import { runtimeDatabaseUrl } from '../lib/runtime-context.js'
import { schemaSql } from './schema.js'

function activeDatabaseUrl(): string {
  return runtimeDatabaseUrl() || env.databaseUrl
}

/**
 * Dual-driver database layer.
 *  - DATABASE_URL set  -> hosted Postgres (Neon/Supabase/RDS) via the `pg` driver
 *  - DATABASE_URL unset -> embedded Postgres (PGlite): file-backed locally,
 *    in-memory on serverless (demo mode, data resets on cold start).
 * Both speak the same dialect ($1 params), so all SQL is shared.
 */

export type QueryResult = { rows: any[]; rowCount: number }

let pglite: any = null
const pgPools = new Map<string, any>()

async function getPglite(): Promise<any> {
  if (!pglite) {
    const { PGlite } = await import('@electric-sql/pglite')
    const location = activeDatabaseUrl() ? null : (env.pgliteDir ?? 'memory://')
    pglite = new PGlite(location!)
  }
  return pglite
}

async function getPool(): Promise<any> {
  const connectionString = activeDatabaseUrl()
  if (!connectionString) throw new Error('Postgres pool requested without an active database URL')
  const existing = pgPools.get(connectionString)
  if (existing) return existing
  const pgMod: any = await import('pg')
  const pg = pgMod.default ?? pgMod
  const pool = new pg.Pool({ connectionString, max: 5 })
  pgPools.set(connectionString, pool)
  return pool
}

export function dbMode(): 'postgres' | 'pglite' {
  return activeDatabaseUrl() ? 'postgres' : 'pglite'
}

export async function query(sql: string, params: any[] = []): Promise<QueryResult> {
  if (activeDatabaseUrl()) {
    const pool = await getPool()
    const res: any = await pool.query(sql, params)
    // Multi-statement simple-query (migrate) returns an ARRAY of results.
    if (Array.isArray(res)) {
      const last = res[res.length - 1] ?? {}
      return { rows: last.rows ?? [], rowCount: last.rowCount ?? 0 }
    }
    return { rows: res.rows ?? [], rowCount: res.rowCount ?? (res.rows ?? []).length }
  }
  const db = await getPglite()
  const res = await db.query(sql, params)
  return { rows: res.rows ?? [], rowCount: res.affectedTuples ?? res.rows?.length ?? 0 }
}

/**
 * A bounded readiness check: one trivial query, reported as a class of failure rather than a
 * driver message.
 *
 * The timeout is the point of the function. A health endpoint that waits for a database that is
 * hanging is indistinguishable from a dead process, and the driver's own message can carry the
 * host and database name, which a public endpoint must never print. So this maps every outcome to
 * `ok`, a duration, and one of three classes: `timeout`, `unreachable`, `error`.
 */
export type DbProbe = { ok: boolean; ms: number; error?: 'timeout' | 'unreachable' | 'error' }

const PROBE_TIMEOUT = Symbol('probe_timeout')

export async function probe(timeoutMs = 2000): Promise<DbProbe> {
  const started = Date.now()
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      query('SELECT 1 AS ok'),
      new Promise((_resolve, reject) => {
        timer = setTimeout(() => reject(PROBE_TIMEOUT), timeoutMs)
      }),
    ])
    return { ok: true, ms: Date.now() - started }
  } catch (e: any) {
    const code = String(e?.code ?? '')
    const error: DbProbe['error'] =
      e === PROBE_TIMEOUT
        ? 'timeout'
        : /ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|ETIMEDOUT|ENETUNREACH|EAI_AGAIN/.test(code) || /ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|ETIMEDOUT/.test(String(e?.message ?? ''))
          ? 'unreachable'
          : 'error'
    return { ok: false, ms: Date.now() - started, error }
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export async function one(sql: string, params: any[] = []): Promise<any | null> {
  const r = await query(sql, params)
  return r.rows[0] ?? null
}

/** Run fn inside a transaction. q(sql, params) uses the same connection. */
export async function tx<T>(fn: (q: (sql: string, params?: any[]) => Promise<QueryResult>) => Promise<T>): Promise<T> {
  if (activeDatabaseUrl()) {
    const pool = await getPool()
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const q = (sql: string, params: any[] = []) => client.query(sql, params)
      const out = await fn(q as any)
      await client.query('COMMIT')
      return out
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {})
      throw e
    } finally {
      client.release()
    }
  }
  const db = await getPglite()
  return await db.transaction(async (tdb: any) => {
    const q = (sql: string, params: any[] = []) => tdb.query(sql, params)
    return fn(q as any)
  })
}

let migrated = false

/**
 * Read-only Worker readiness gate. Cloudflare request handlers never execute DDL using the
 * application database credential; schema changes are applied by a separate migration process.
 */
export async function assertSchemaReady(): Promise<void> {
  const row = await one(
    `SELECT
       to_regclass('public.agent_tasks') IS NOT NULL AS has_tasks,
       to_regclass('public.agent_artifacts') IS NOT NULL AS has_artifacts,
       to_regclass('public.agents') IS NOT NULL AS has_agents,
       to_regclass('public.users') IS NOT NULL AS has_users,
       EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='agent_tasks' AND column_name='lease_expires_at') AS has_task_lease,
       EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='agent_tasks' AND column_name='user_context') AS has_task_context,
       EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='agent_tasks' AND column_name='owner_agent_id') AS has_task_owner,
       EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='agent_tasks' AND column_name='claim_token') AS has_task_claim_token,
       EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='agent_tasks' AND column_name='pipeline_id') AS has_task_pipeline,
       EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='agent_tasks' AND column_name='stage_id') AS has_task_stage,
       EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='agent_runs' AND column_name='task_id') AS has_run_task_id,
       EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='agent_runs' AND column_name='correlation_id') AS has_run_correlation_id,
       EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='agent_runs' AND column_name='spend_usd_micros') AS has_run_spend,
       EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='agent_artifacts' AND column_name='task_id') AS has_artifact_task_id,
       EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='agent_artifacts' AND column_name='pipeline_id') AS has_artifact_pipeline,
       EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='agent_artifacts' AND column_name='stage_id') AS has_artifact_stage,
       EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='agent_artifacts' AND column_name='user_id') AS has_artifact_user`
  ) as Record<string, boolean> | null
  const missing = [
    !row?.has_tasks && 'agent_tasks table',
    !row?.has_artifacts && 'agent_artifacts table',
    !row?.has_agents && 'agents table',
    !row?.has_users && 'users table',
    !row?.has_task_lease && 'agent_tasks.lease_expires_at',
    !row?.has_task_context && 'agent_tasks.user_context',
    !row?.has_task_owner && 'agent_tasks.owner_agent_id',
    !row?.has_task_claim_token && 'agent_tasks.claim_token',
    !row?.has_task_pipeline && 'agent_tasks.pipeline_id',
    !row?.has_task_stage && 'agent_tasks.stage_id',
    !row?.has_run_task_id && 'agent_runs.task_id',
    !row?.has_run_correlation_id && 'agent_runs.correlation_id',
    !row?.has_run_spend && 'agent_runs.spend_usd_micros',
    !row?.has_artifact_task_id && 'agent_artifacts.task_id',
    !row?.has_artifact_pipeline && 'agent_artifacts.pipeline_id',
    !row?.has_artifact_stage && 'agent_artifacts.stage_id',
    !row?.has_artifact_user && 'agent_artifacts.user_id',
  ].filter(Boolean)
  if (missing.length) {
    throw new Error(`Cloudflare database schema is not ready; apply controlled migrations for: ${missing.join(', ')}`)
  }
}

export async function migrate(): Promise<void> {
  if (migrated) return
  if (activeDatabaseUrl()) {
    await query(schemaSql) // pg simple-query protocol allows multi-statement when unparameterized
  } else {
    const db = await getPglite()
    await db.exec(schemaSql)
  }
  migrated = true
}
