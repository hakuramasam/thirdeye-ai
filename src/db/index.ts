import { AsyncLocalStorage } from 'node:async_hooks'
import { env } from '../lib/env.js'

/**
 * Dual-driver database layer.
 *  - DATABASE_URL set  -> hosted Postgres (Neon/Supabase/RDS) via the `pg` driver
 *  - DATABASE_URL unset -> embedded Postgres (PGlite): file-backed locally,
 *    in-memory on serverless (demo mode, data resets on cold start).
 * Both speak the same dialect ($1 params), so all SQL is shared.
 */

export type QueryResult = { rows: any[]; rowCount: number }

let pglite: any = null
let pgPool: any = null
let neonHttp: any = null
let runtimeDatabaseUrl = env.databaseUrl
let workerDatabaseConfigured = false
let workerDatabaseClientUsed = false
type WorkerDatabaseContext = { client: any; connected: Promise<void> | null }
const workerDatabaseContext = new AsyncLocalStorage<WorkerDatabaseContext>()

/**
 * Install the Cloudflare Hyperdrive connection before the first request touches the database.
 * The binding is deployment-scoped and must never change after the pool has been created.
 */
export function configureWorkerDatabase(connectionString: string): void {
  const value = String(connectionString ?? '').trim()
  if (!/^postgres(ql)?:\/\//i.test(value)) {
    throw new Error('STAGING_DB Hyperdrive binding is missing a valid Postgres connection string')
  }
  if ((pgPool || neonHttp || workerDatabaseClientUsed) && runtimeDatabaseUrl !== value) {
    throw new Error('database binding cannot change after the Worker database client has been initialized')
  }
  if (workerDatabaseConfigured && runtimeDatabaseUrl !== value) {
    throw new Error('database binding changed during the lifetime of this Worker')
  }
  runtimeDatabaseUrl = value
  workerDatabaseConfigured = true
}

function hasPostgresDatabase(): boolean {
  return Boolean(runtimeDatabaseUrl)
}

async function getPglite(): Promise<any> {
  if (!pglite) {
    const { PGlite } = await import('@electric-sql/pglite')
    const location = hasPostgresDatabase() ? null : (env.pgliteDir ?? 'memory://')
    pglite = new PGlite(location!)
  }
  return pglite
}

/**
 * True when this code is running inside a Cloudflare Worker.
 *
 * Workers expose this exact userAgent string. It matters here because `pg` opens a raw TCP socket,
 * and Workers do not have one: the runtime emulates it over a connect() shim that is slow and
 * occasionally just stalls. That is what produced the intermittent
 * `database: {ok: false, error: "timeout"}` at the 2000ms mark on /api/healthz while the database
 * itself was perfectly healthy.
 */
export function isCloudflareWorkers(): boolean {
  return typeof navigator !== 'undefined' && navigator.userAgent === 'Cloudflare-Workers'
}

/**
 * The stateless HTTP driver, used for single statements on Workers.
 *
 * Measured on the deployed Worker: a WebSocket pool answers warm queries in 40-140ms but pays a
 * handshake on every cold isolate, and that handshake intermittently failed outright. The HTTP
 * driver has no connection to establish at all, which is exactly what a per-request runtime wants.
 * It cannot hold a session, so transactions and the multi-statement migrate stay on the pool.
 */
async function getHttp(): Promise<any> {
  if (!neonHttp) {
    const { neon } = await import('@neondatabase/serverless')
    neonHttp = neon(runtimeDatabaseUrl)
  }
  return neonHttp
}

async function getPool(): Promise<any> {
  if (!pgPool) {
    const pgMod: any = await import('pg')
    const pg = pgMod.default ?? pgMod
    pgPool = new pg.Pool({ connectionString: runtimeDatabaseUrl, max: 5 })
  }
  return pgPool
}

/**
 * Hyperdrive owns the upstream pool. Create one node-postgres Client per Worker invocation and
 * share it across that invocation's database operations through AsyncLocalStorage. Cloudflare
 * cleans up the edge client at request end; no module-global socket pool or client.end() is used.
 */
export async function runWithWorkerDatabaseClient<T>(fn: () => Promise<T>): Promise<T> {
  if (!workerDatabaseConfigured) throw new Error('STAGING_DB is not configured for this Worker')
  const pgMod: any = await import('pg')
  const pg = pgMod.default ?? pgMod
  const context: WorkerDatabaseContext = {
    client: new pg.Client({ connectionString: runtimeDatabaseUrl }),
    connected: null,
  }
  workerDatabaseClientUsed = true
  return workerDatabaseContext.run(context, fn)
}

/** Exposed for lifecycle tests; application code should use query()/tx() instead. */
export function hasWorkerDatabaseClientContext(): boolean {
  return Boolean(workerDatabaseContext.getStore())
}

async function getWorkerDatabaseClient(): Promise<any> {
  const context = workerDatabaseContext.getStore()
  if (!context) throw new Error('Worker database operation occurred outside its request context')
  if (!context.connected) context.connected = context.client.connect()
  await context.connected
  return context.client
}

export function dbMode(): 'postgres' | 'pglite' {
  return hasPostgresDatabase() ? 'postgres' : 'pglite'
}

export async function query(sql: string, params: any[] = []): Promise<QueryResult> {
  if (hasPostgresDatabase()) {
    const execute = async (client: any): Promise<QueryResult> => {
      const res: any = await client.query(sql, params)
      // Multi-statement simple-query (migrate) returns an ARRAY of results.
      if (Array.isArray(res)) {
        const last = res[res.length - 1] ?? {}
        return { rows: last.rows ?? [], rowCount: last.rowCount ?? 0 }
      }
      return { rows: res.rows ?? [], rowCount: res.rowCount ?? (res.rows ?? []).length }
    }
    if (workerDatabaseConfigured) return execute(await getWorkerDatabaseClient())
    if (isCloudflareWorkers()) {
      const http = await getHttp()
      const rows: any[] = await http.query(sql, params)
      return { rows, rowCount: rows.length }
    }
    const pool = await getPool()
    return execute(pool)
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

/**
 * A cold Worker isolate has no pooled connection yet, so the first probe pays a full WebSocket
 * handshake to Neon before the query even starts. At a flat 2000ms that handshake intermittently
 * lost the race and the endpoint reported `timeout` on a perfectly healthy database. Measured warm
 * latency is 40-220ms, so the larger budget only applies where the connection is not yet open.
 */
const PROBE_TIMEOUT_WARM_MS = 2000
const PROBE_TIMEOUT_COLD_MS = 6000

export async function probe(
  timeoutMs = isCloudflareWorkers() ? PROBE_TIMEOUT_COLD_MS : PROBE_TIMEOUT_WARM_MS
): Promise<DbProbe> {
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
  if (hasPostgresDatabase()) {
    const run = async (client: any): Promise<T> => {
      try {
        await client.query('BEGIN')
        const q = (sql: string, params: any[] = []) => client.query(sql, params)
        const out = await fn(q as any)
        await client.query('COMMIT')
        return out
      } catch (e) {
        await client.query('ROLLBACK').catch(() => {})
        throw e
      }
    }
    if (workerDatabaseConfigured) return run(await getWorkerDatabaseClient())
    const pool = await getPool()
    const client = await pool.connect()
    try {
      return await run(client)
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

/** Refuse to initialize the staging Worker against any database other than the intended Neon DB. */
export function assertStagingDatabaseName(databaseName: unknown): void {
  if (String(databaseName ?? '').trim() !== 'thirdeye_staging') {
    throw new Error('STAGING_DB identity mismatch: expected database thirdeye_staging; refusing schema bootstrap')
  }
}

/** Close process-local database resources for graceful shutdown and process-boundary tests. */
export async function closeDatabase(): Promise<void> {
  neonHttp = null
  if (pgPool) {
    const pool = pgPool
    pgPool = null
    await pool.end()
  }
  if (pglite) {
    const database = pglite
    pglite = null
    await database.close()
  }
  migrated = false
}

export async function migrate(): Promise<void> {
  if (migrated) return
  // Verify the binding target before executing any DDL; a wrong writable database must never be
  // silently initialized as this staging runtime.
  if (workerDatabaseConfigured) {
    const identity = await one('SELECT current_database() AS database_name') as { database_name?: string } | null
    assertStagingDatabaseName(identity?.database_name)
  }
  // Imported, not read from disk: a Worker has no filesystem, and readFileSync threw there while
  // the health endpoints still answered, so the app looked healthy and served 500s.
  const { SCHEMA_SQL: schema } = await import('./schemaText.js')
  if (hasPostgresDatabase()) {
    if (workerDatabaseConfigured) {
      await query(schema) // request-scoped client speaks the wire protocol, so multi-statement works unparameterized
    } else if (isCloudflareWorkers()) {
      // Deliberately the pool, not query(): the HTTP driver runs one statement per request, and this
      // is the whole schema. The pool speaks the wire protocol, so the multi-statement simple query
      // works exactly as it did under pg.
      const pool = await getPool()
      await pool.query(schema)
    } else {
      await query(schema) // pg simple-query protocol allows multi-statement when unparameterized
    }
  } else {
    const db = await getPglite()
    await db.exec(schema)
  }
  // Validate the full lifecycle column contract before any recovery statement can rely on it.
  // Column-name-only checks let malformed legacy schemas pass bootstrap and fail later in claims.
  const taskSchema = await query(
    `SELECT column_name, data_type, is_nullable, column_default
       FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'agent_tasks'
        AND column_name IN ('id','correlation_id','status','owner_agent_id','lease_token','lease_expires_at','claim_generation')`
  )
  const actualColumns = new Map(taskSchema.rows.map((column: any) => [String(column.column_name), column]))
  const expectedColumns: Record<string, { dataType: string; nullable: 'YES' | 'NO'; defaultZero?: boolean }> = {
    id: { dataType: 'text', nullable: 'NO' },
    correlation_id: { dataType: 'text', nullable: 'NO' },
    status: { dataType: 'text', nullable: 'NO' },
    owner_agent_id: { dataType: 'text', nullable: 'YES' },
    lease_token: { dataType: 'text', nullable: 'YES' },
    lease_expires_at: { dataType: 'timestamp with time zone', nullable: 'YES' },
    claim_generation: { dataType: 'integer', nullable: 'NO', defaultZero: true },
  }
  const schemaProblems = Object.entries(expectedColumns).flatMap(([name, expected]) => {
    const actual = actualColumns.get(name) as any
    if (!actual) return [`missing ${name}`]
    const problems: string[] = []
    if (actual.data_type !== expected.dataType) problems.push(`${name} must be ${expected.dataType}, found ${actual.data_type}`)
    if (actual.is_nullable !== expected.nullable) problems.push(`${name} nullable must be ${expected.nullable}, found ${actual.is_nullable}`)
    if (expected.defaultZero && !/^0(?:::integer)?$/.test(String(actual.column_default ?? '').trim())) {
      problems.push(`${name} must default to 0, found ${actual.column_default ?? 'no default'}`)
    }
    return problems
  })
  if (schemaProblems.length) {
    throw new Error(`database schema mismatch: public.agent_tasks lifecycle definitions are invalid (${schemaProblems.join('; ')}); verify the staging database binding and schema migration`)
  }

  // Rows created before lease columns existed cannot be reclaimed by an expiry predicate.
  // Requeue them once during migration, fencing the legacy owner and counting the interrupted pass.
  await query(
    `UPDATE agent_tasks
        SET status = 'queued', owner_agent_id = NULL, lease_token = NULL, lease_expires_at = NULL,
            attempt = attempt + 1,
            error = 'Recovered legacy in-progress task without a lease expiry during schema migration',
            updated_at = now()
      WHERE status = 'in_progress' AND (lease_token IS NULL OR lease_expires_at IS NULL)`
  )
  migrated = true
}
