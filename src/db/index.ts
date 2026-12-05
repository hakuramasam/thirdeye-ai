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

async function getPglite(): Promise<any> {
  if (!pglite) {
    const { PGlite } = await import('@electric-sql/pglite')
    const location = env.databaseUrl ? null : (env.pgliteDir ?? 'memory://')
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
    neonHttp = neon(env.databaseUrl)
  }
  return neonHttp
}

async function getPool(): Promise<any> {
  if (!pgPool) {
    const pgMod: any = await import('pg')
    const pg = pgMod.default ?? pgMod
    pgPool = new pg.Pool({ connectionString: env.databaseUrl, max: 5 })
  }
  return pgPool
}

export function dbMode(): 'postgres' | 'pglite' {
  return env.databaseUrl ? 'postgres' : 'pglite'
}

export async function query(sql: string, params: any[] = []): Promise<QueryResult> {
  if (env.databaseUrl) {
    if (isCloudflareWorkers()) {
      const http = await getHttp()
      const rows: any[] = await http.query(sql, params)
      return { rows, rowCount: rows.length }
    }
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
  if (env.databaseUrl) {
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

export async function migrate(): Promise<void> {
  if (migrated) return
  // Imported, not read from disk: a Worker has no filesystem, and readFileSync threw there while
  // the health endpoints still answered, so the app looked healthy and served 500s.
  const { SCHEMA_SQL: schema } = await import('./schemaText.js')
  if (env.databaseUrl) {
    // Deliberately the pool, not query(): the HTTP driver runs one statement per request, and this
    // is the whole schema. The pool speaks the wire protocol, so the multi-statement simple query
    // works exactly as it did under pg.
    const pool = await getPool()
    await pool.query(schema)
  } else {
    const db = await getPglite()
    await db.exec(schema)
  }
  migrated = true
}
