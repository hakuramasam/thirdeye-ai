import { AsyncLocalStorage } from 'node:async_hooks'

type RuntimeDatabase = { connectionString: string; bindings: Record<string, unknown> }

type HyperdriveBinding = { connectionString?: unknown }
type WorkerDatabaseResolution = { connectionString: string; source: 'STAGING_DB' | 'PRODUCTION_DB' }

/** Resolve only the database binding explicitly assigned to APP_ENV. Never cross-fallback. */
export function resolveWorkerDatabaseBinding(
  appEnv: string | undefined,
  bindings: Record<string, unknown>,
): WorkerDatabaseResolution | null {
  const name = appEnv === 'staging' ? 'STAGING_DB' : appEnv === 'production' ? 'PRODUCTION_DB' : null
  if (!name) return null
  const binding = bindings[name] as HyperdriveBinding | undefined
  const connectionString = typeof binding?.connectionString === 'string' ? binding.connectionString.trim() : ''
  if (!connectionString) return null
  return { connectionString, source: name }
}
const databaseContext = new AsyncLocalStorage<RuntimeDatabase>()

/** Bind a Cloudflare Hyperdrive connection string to one request without mutating process.env. */
export function withDatabaseUrl<T>(connectionString: string, callback: () => T, bindings: Record<string, unknown> = {}): T {
  const value = String(connectionString ?? '').trim()
  if (!value) throw new Error('Cloudflare database binding is empty')
  return databaseContext.run({ connectionString: value, bindings }, callback)
}

export function runtimeDatabaseUrl(): string | null {
  return databaseContext.getStore()?.connectionString ?? null
}

/** Read a secret or variable from the current Cloudflare request without process.env mutation. */
export function runtimeBinding(name: string): string | undefined {
  const value = databaseContext.getStore()?.bindings?.[name]
  return typeof value === 'string' ? value : undefined
}

/** Read all bindings for deriving provider-key maps without exposing them in logs. */
export function runtimeBindings(): Record<string, unknown> {
  return databaseContext.getStore()?.bindings ?? {}
}
