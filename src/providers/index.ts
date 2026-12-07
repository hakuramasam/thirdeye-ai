import { one } from '../db/index.js'
import { decryptSecret, env } from '../lib/env.js'
import type { PinnedResponse } from '../lib/ssrf.js'
import { pickProviderKey, providerKeyPool } from '../lib/keypool.js'
import type { ModelRow } from '../lib/pricing.js'
import type { UserRow } from '../lib/types.js'
import { callAnthropicChat, callAnthropicStream } from './anthropic.js'
import { callMockChat, callMockStream } from './mock.js'
import { callOpenAIChat, callOpenAIStream } from './openai.js'

export class UpstreamError extends Error {
  status: number
  payload: any

  constructor(message: string, status: number = 500, payload?: any) {
    super(message)
    this.name = 'UpstreamError'
    this.status = status
    this.payload = payload ?? {
      error: { message, type: status === 402 ? 'billing' : 'upstream', code: status },
    }
  }
}

/**
 * A timeout for one upstream request. AbortSignal.timeout needs a positive integer, and a
 * fractional or tiny value would throw a RangeError before the request is even sent, which would
 * be recorded as a crash instead of a deadline.
 */
export function requestSignal(timeoutMs?: number): AbortSignal | undefined {
  if (!timeoutMs || !Number.isFinite(timeoutMs)) return undefined
  return AbortSignal.timeout(Math.max(1, Math.floor(timeoutMs)))
}

/** Map an aborted request to a named 504 so the run records "timed out" and not a mystery. */
export function mapTimeoutError(e: any, timeoutMs?: number): never {
  if (e?.name === 'TimeoutError' || e?.name === 'AbortError') {
    const message = `provider call timed out after ${Math.floor(Number(timeoutMs) || 0)}ms`
    throw new UpstreamError(message, 504, { error: { message, type: 'timeout', code: 504 } })
  }
  throw e
}

export type ProviderCall = {
  model: ModelRow
  byok: boolean
  call(params: Record<string, any>, opts?: { timeoutMs?: number }): Promise<{
    content: string
    prompt_tokens: number
    completion_tokens: number
    tool_calls?: any[]
    raw?: any
  }>
  stream(params: Record<string, any>): Promise<PinnedResponse | Response>
}

// Branded aliases. A caller may name a model as thirdeye/<model> or thirdeye-<model> and we
// resolve it to the canonical catalogue id. Nothing is renamed upstream, so both forms keep
// working; the alias only makes our platform visible in a client's model picker.
export const BRAND_ALIAS_PREFIXES = ['thirdeye/', 'thirdeye-', 'thirdeye_']

export function canonicalModelId(requested: string): string {
  const raw = String(requested || '').trim()
  for (const prefix of BRAND_ALIAS_PREFIXES) {
    if (raw.toLowerCase().startsWith(prefix)) return raw.slice(prefix.length)
  }
  return raw
}

// 30-second TTL cache for getModelRow. Per process: after an admin mutation this instance sees
// the change immediately, but other serverless instances keep their copy for up to the TTL.
const modelCache = new Map<string, { row: ModelRow | null; expiresAt: number }>()
// Bumped on every invalidation so an in-flight lookup cannot repopulate the cache with a row
// that was already stale when the query started.
let cacheGeneration = 0

export async function getModelRow(modelName: string): Promise<ModelRow | null> {
  const now = Date.now()
  const cached = modelCache.get(modelName)
  if (cached && now < cached.expiresAt) {
    return cached.row
  }

  // Exact catalogue id wins, so a real model whose name starts with the brand prefix
  // (thirdeye-mock) is never mistaken for an alias. Only then try the stripped form.
  const canonical = canonicalModelId(modelName)
  const generation = cacheGeneration
  const row =
    (await one('SELECT * FROM models_catalog WHERE model = $1', [modelName])) ??
    (canonical === modelName ? null : await one('SELECT * FROM models_catalog WHERE model = $1', [canonical]))
  if (generation === cacheGeneration) {
    modelCache.set(modelName, { row, expiresAt: now + 30000 })
  }
  return row
}

/**
 * Drop every cached catalog row in THIS process, so the next lookup here reads fresh prices
 * after an admin mutation. Other serverless instances converge on their next TTL expiry (30s).
 */
export function invalidateModelCache(): void {
  cacheGeneration++
  modelCache.clear()
}

export function deriveProviderName(model: ModelRow): string {
  if (model.provider === 'openai' || model.provider === 'anthropic' || model.provider === 'mock') {
    return model.provider
  }
  if (model.base_url) {
    try {
      const url = new URL(model.base_url.startsWith('http') ? model.base_url : `https://${model.base_url}`)
      let host = url.hostname.toLowerCase()
      host = host.replace(/^api\./, '').replace(/\.[a-z]+$/, '')
      return host
    } catch (_) {
      return model.provider
    }
  }
  return model.provider
}

/**
 * Consume one pool slot and return the platform key for this call. Called per call/stream
 * invocation, not once per ProviderCall, so a multi-step agent run pays one RPM slot per
 * upstream request instead of one for the whole run.
 */
async function platformKeyOrThrow(providerName: string): Promise<string> {
  const pick = await pickProviderKey(providerName)
  if (!pick.ok) {
    if (pick.reason === 'exhausted') {
      // "rate limit" and "try again in Ns" are the shapes the runner's retry classifier
      // recognizes, so a multi-step agent run waits out the window instead of failing fast.
      const message = `Every platform key for provider ${providerName} is rate limited right now. Try again in ${pick.retry_after_seconds}s or use BYOK.`
      throw new UpstreamError(
        message,
        429,
        {
          error: {
            message,
            type: 'rate_limit',
            code: 429,
            retry_after_seconds: pick.retry_after_seconds,
          },
        }
      )
    }
    throw new UpstreamError(
      `No API key available for provider ${providerName}. Add one in the dashboard (BYOK) or use a model the platform brokers.`,
      402,
      {
        error: {
          message: `No API key available for provider ${providerName}. Add one in the dashboard (BYOK) or use a model the platform brokers.`,
          type: 'billing',
          code: 402,
        },
      }
    )
  }
  return pick.key
}

export async function resolveProvider(user: UserRow, model: ModelRow): Promise<ProviderCall> {
  const providerName = deriveProviderName(model)

  // Look up BYOK key for this user & provider
  const byokRow = await one('SELECT * FROM byok_keys WHERE user_id = $1 AND provider = $2', [user.id, providerName])

  let byok = false
  let apiKey = ''

  if (byokRow) {
    byok = true
    try {
      apiKey = decryptSecret(byokRow.key_ciphertext)
    } catch (_) {
      apiKey = ''
    }
  } else {
    byok = false
    if (model.provider === 'mock') {
      apiKey = ''
    } else {
      // Existence check only: no pool slot is consumed here. A zero-balance caller must not
      // burn the pool's per-minute quota before the gateway's balance check refuses it. The
      // actual slot is consumed per call/stream invocation, inside platformKeyOrThrow.
      if (providerKeyPool(providerName).length === 0) {
        throw new UpstreamError(
          `No API key available for provider ${providerName}. Add one in the dashboard (BYOK) or use a model the platform brokers.`,
          402,
          {
            error: {
              message: `No API key available for provider ${providerName}. Add one in the dashboard (BYOK) or use a model the platform brokers.`,
              type: 'billing',
              code: 402,
            },
          }
        )
      }
      apiKey = ''
    }
  }

  return {
    model,
    byok,
    async call(params: Record<string, any>, opts?: { timeoutMs?: number }) {
      const p = { ...params, model: model.upstream_model }
      if (model.provider === 'mock') {
        return callMockChat(p)
      }
      const key = byok ? apiKey : await platformKeyOrThrow(providerName)
      if (model.provider === 'anthropic') {
        return callAnthropicChat({ apiKey: key, params: p, timeoutMs: opts?.timeoutMs })
      }
      return callOpenAIChat({ baseUrl: model.base_url, apiKey: key, params: p, timeoutMs: opts?.timeoutMs })
    },
    async stream(params: Record<string, any>) {
      const p = { ...params, model: model.upstream_model }
      if (model.provider === 'mock') {
        return callMockStream(p)
      }
      const key = byok ? apiKey : await platformKeyOrThrow(providerName)
      if (model.provider === 'anthropic') {
        return callAnthropicStream({ apiKey: key, params: p })
      }
      return callOpenAIStream({ baseUrl: model.base_url, apiKey: key, params: p })
    },
  }
}
