import { env } from './env.js'
import { checkBucketLimit } from './ratelimit.js'

/**
 * Platform provider key pooling. One `PROV_<NAME>_API_KEY` means every brokered call competes for
 * a single upstream account's rate limit. A pool (`PROV_<NAME>_API_KEYS`, comma separated) spreads
 * that traffic across accounts, and `PROV_<NAME>_RPM` optionally caps each pooled key per minute
 * so one saturated account is skipped instead of failing the call.
 */

export type ProviderKeyPick =
  | { ok: true; key: string; slot: number; pool_size: number }
  | { ok: false; reason: 'empty' }
  | { ok: false; reason: 'exhausted'; retry_after_seconds: number }

/** Full pool for a provider: the `PROV_<NAME>_API_KEYS` entries plus the single `PROV_<NAME>_API_KEY`, deduplicated so listing the same upstream key twice cannot double its quota. */
export function providerKeyPool(provider: string): string[] {
  const name = String(provider || '').toLowerCase()
  const pooled = env.providerKeyPools[name] ?? []
  const single = env.providerKeys[name]
  const merged = single ? [single, ...pooled] : pooled
  return [...new Set(merged.map((k) => k.trim()).filter(Boolean))]
}

// Per-provider cursors, so interleaved calls across different pools do not disturb each other's
// rotation. Process-local: separate serverless instances rotate independently.
const cursors = new Map<string, number>()

/**
 * Pick the next usable platform key for a provider. Round-robin start point, so consecutive calls
 * spread across the pool. With an RPM configured, a key whose fixed-window bucket is exhausted is
 * skipped for the rest of the minute; when every key is exhausted the caller gets `exhausted` with
 * the soonest reset. Buckets live in `ratelimit_counters` under a namespaced id that carries no
 * secret material, only the provider name and slot index.
 */
export async function pickProviderKey(provider: string): Promise<ProviderKeyPick> {
  const name = String(provider || '').toLowerCase()
  const pool = providerKeyPool(name)
  if (pool.length === 0) return { ok: false, reason: 'empty' }

  const rpm = env.providerKeyRpm[name] ?? 0
  const start = (cursors.get(name) ?? 0) % pool.length
  cursors.set(name, (cursors.get(name) ?? 0) + 1)
  let soonestReset = Infinity

  for (let i = 0; i < pool.length; i++) {
    const slot = (start + i) % pool.length
    if (rpm <= 0) return { ok: true, key: pool[slot], slot, pool_size: pool.length }
    const limit = await checkBucketLimit(`provkey:${name}:${slot}`, rpm)
    if (limit.ok) return { ok: true, key: pool[slot], slot, pool_size: pool.length }
    if (limit.reset_seconds < soonestReset) soonestReset = limit.reset_seconds
  }
  return { ok: false, reason: 'exhausted', retry_after_seconds: soonestReset === Infinity ? 60 : soonestReset }
}
