import { createHash } from 'node:crypto'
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

/** Stable, secret-free bucket identity: a hash of the key material, so growing or reordering the
 *  pool never moves an in-flight fixed-window counter onto a different credential. */
function keySlotId(provider: string, key: string): string {
  return `provkey:${provider}:${createHash('sha256').update(key).digest('hex').slice(0, 16)}`
}

/**
 * Pick the next usable platform key for a provider. Round-robin start point, so consecutive calls
 * spread across the pool. With an RPM configured, a key whose fixed-window bucket is exhausted is
 * skipped for the rest of the minute; when every key is exhausted the caller gets `exhausted` with
 * the soonest reset. Buckets live in `ratelimit_counters` under a namespaced id derived from the
 * key material itself, carrying no secret.
 */
export async function pickProviderKey(provider: string): Promise<ProviderKeyPick> {
  const name = String(provider || '').toLowerCase()
  const pool = providerKeyPool(name)
  if (pool.length === 0) return { ok: false, reason: 'empty' }

  const rpm = env.providerKeyRpm[name] ?? 0
  const start = (cursors.get(name) ?? 0) % pool.length
  let soonestReset = Infinity

  for (let i = 0; i < pool.length; i++) {
    const slot = (start + i) % pool.length
    if (rpm > 0) {
      const limit = await checkBucketLimit(keySlotId(name, pool[slot]), rpm)
      if (!limit.ok) {
        if (limit.reset_seconds < soonestReset) soonestReset = limit.reset_seconds
        continue
      }
    }
    // The cursor jumps to just after the slot that was consumed, so skips over exhausted keys
    // do not skew traffic toward the keys that sit behind them in the rotation.
    cursors.set(name, slot + 1)
    return { ok: true, key: pool[slot], slot, pool_size: pool.length }
  }
  return { ok: false, reason: 'exhausted', retry_after_seconds: soonestReset === Infinity ? 60 : soonestReset }
}
