import { AsyncLocalStorage } from 'node:async_hooks'

type RuntimeDatabase = { connectionString: string }
const databaseContext = new AsyncLocalStorage<RuntimeDatabase>()

/** Bind a Cloudflare Hyperdrive connection string to one request without mutating process.env. */
export function withDatabaseUrl<T>(connectionString: string, callback: () => T): T {
  const value = String(connectionString ?? '').trim()
  if (!value) throw new Error('Cloudflare database binding is empty')
  return databaseContext.run({ connectionString: value }, callback)
}

export function runtimeDatabaseUrl(): string | null {
  return databaseContext.getStore()?.connectionString ?? null
}
