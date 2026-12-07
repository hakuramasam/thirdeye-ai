import { adjustCredit, getBalanceMicros } from '../lib/billing.js'
import { readSession, type SessionApp } from '../lib/session.js'
import type { AppEnv } from '../lib/types.js'
import type { Context } from 'hono'
import { invalidateModelCache } from '../providers/index.js'
import { assertPublicUrl } from '../lib/ssrf.js'
import { providerKeyPool } from '../lib/keypool.js'
import { one } from '../db/index.js'
import { env } from '../lib/env.js'
import { summarize, loadRates } from '../lib/reconcile.js'
import { decideCredit } from '../lib/creditPolicy.js'
import { creditDeposit } from '../lib/billing.js'
import { CHAINS } from '../payments/chains.js'
import { convertPending } from '../payments/convert.js'
import { settleConversion } from '../lib/settle.js'
import { query, tx } from '../db/index.js'
import { fundAgentCredit } from '../agents/credit.js'

/** Ops endpoints gated by MASTER_KEY. Used for manual credits (promos, refunds, testing). */
export function registerAdminRoutes(app: SessionApp) {
  /**
   * GET /api/admin/agents/credit — every agent's own inference pot, so a team can be
   * funded and audited member by member instead of through one shared balance.
   */
  app.get('/api/admin/agents/credit', async (c) => {
    if (c.req.header('x-master-key') !== env.masterKey) return c.json({ error: { message: 'Forbidden', type: 'auth', code: 403 } }, 403)
    const r = await query(
      `SELECT id, name, status, credit_usd_micros, budget_usd_micros FROM agents ORDER BY id`
    )
    const total = r.rows.reduce((n: number, x: any) => n + Number(x.credit_usd_micros ?? 0), 0)
    return c.json({ agents: r.rows, total_usd_micros: total })
  })

  /**
   * POST /api/admin/agents/:id/credit — add to (default) or set one agent's pot.
   * Body: { usd_micros, mode?: 'add' | 'set' }.
   */
  app.post('/api/admin/agents/:id/credit', async (c) => {
    if (c.req.header('x-master-key') !== env.masterKey) return c.json({ error: { message: 'Forbidden', type: 'auth', code: 403 } }, 403)
    const body = await c.req.json().catch(() => ({} as any))
    const amount = Number(body?.usd_micros)
    const mode = body?.mode === 'set' ? 'set' : 'add'
    if (!Number.isFinite(amount) || amount < 0) {
      return c.json({ error: { message: 'usd_micros must be a non-negative integer', type: 'invalid_request', code: 400 } }, 400)
    }
    const after = await fundAgentCredit(c.req.param('id'), Math.trunc(amount), mode)
    if (after == null) return c.json({ error: { message: 'Agent not found', type: 'not_found', code: 404 } }, 404)
    return c.json({ ok: true, id: c.req.param('id'), mode, credit_usd_micros: after })
  })

  /**
   * POST /api/admin/convert — run one conversion pass over pending volatile-token deposits.
   * Each deposit is claimed, swapped from a wallet we can sign for, measured, and settled.
   */
  app.post('/api/admin/convert', async (c) => {
    if (c.req.header('x-master-key') !== env.masterKey) return c.json({ error: { message: 'Forbidden', type: 'auth', code: 403 } }, 403)
    const body = await c.req.json().catch(() => ({}))
    const result = await convertPending({ limit: Number(body?.limit ?? 5) })
    return c.json({ ok: true, ...result })
  })

  /**
   * POST /api/admin/payments/:id/settle — record what a swap actually realised for a
   * pending volatile-token deposit, and release credit for that amount only. This is the
   * hook the conversion executor calls; it is the only way a pending payment becomes credit.
   */
  app.post('/api/admin/payments/:id/settle', async (c) => {
    if (c.req.header('x-master-key') !== env.masterKey) return c.json({ error: { message: 'Forbidden', type: 'auth', code: 403 } }, 403)
    const body = await c.req.json().catch(() => ({}))
    const realised = Math.floor(Number(body?.realised_usd_micros))
    const swapTx = String(body?.swap_tx || '').trim()
    if (!Number.isFinite(realised) || realised < 0) {
      return c.json({ error: { message: 'realised_usd_micros must be a non-negative integer', type: 'invalid_request', code: 400 } }, 400)
    }
    if (!swapTx) return c.json({ error: { message: 'swap_tx is required', type: 'invalid_request', code: 400 } }, 400)

    const p = await one('SELECT * FROM payments WHERE id = $1', [c.req.param('id')])
    if (!p) return c.json({ error: { message: 'Payment not found', type: 'not_found', code: 404 } }, 404)
    if (p.status !== 'pending_conversion') {
      return c.json({ error: { message: `Payment is ${p.status}, not pending_conversion`, type: 'conflict', code: 409 } }, 409)
    }

    const chainSlug = p.chain_slug || 'base'
    const decision = decideCredit({
      chainSlug,
      token: p.token,
      oracleMicros: Number(p.usd_value_micros ?? 0),
      realisedMicros: realised,
    })
    if (decision.status !== 'credited') {
      return c.json({ ok: false, credit_status: decision.status, credit_reason: decision.reason }, 200)
    }

    // Mark first, credit second: a crash between the two leaves the payment claimed for
    // audit rather than silently double-creditable, and the deposit idempotency key
    // (chain + swap tx + settlement token) makes a retry converge.
    const updated = await one(
      `UPDATE payments SET status = 'recorded', realised_usd_micros = $1, settlement_swap_tx = $2 WHERE id = $3 AND status = 'pending_conversion' RETURNING id`,
      [realised, swapTx, p.id]
    )
    if (!updated) return c.json({ error: { message: 'Payment was settled concurrently', type: 'conflict', code: 409 } }, 409)

    const settlement = CHAINS.find((x: any) => x.id === chainSlug)?.settlement
    let toKeyId: string | null = null
    if (p.intent_id) {
      const it = await one('SELECT api_key_id FROM payment_intents WHERE id = $1', [p.intent_id])
      toKeyId = it?.api_key_id ?? null
    }
    const dep = await creditDeposit(p.user_id, decision.creditMicros, {
      chain: chainSlug,
      txHash: swapTx,
      token: settlement?.address ?? 'settlement',
    }, { toKeyId })
    return c.json({
      ok: true,
      credited_usd_micros: decision.creditMicros,
      loaded_to: toKeyId ? 'key' : 'account',
      api_key_id: toKeyId,
      key_credit_usd_micros: (dep as any).keyCredit ?? null,
      balance_usd_micros: dep.balance,
      credit_reason: decision.reason,
    })
  })

  /**
   * POST /api/admin/reconcile — rebuild every charged row from stored tokens and the rate
   * card, and report anything we cannot reproduce. Ops only.
   */
  app.post('/api/admin/reconcile', async (c) => {
    if (c.req.header('x-master-key') !== env.masterKey) return c.json({ error: { message: 'Forbidden', type: 'auth', code: 403 } }, 403)
    const body = await c.req.json().catch(() => ({}))
    const hours = Math.min(Math.max(Number(body?.hours ?? 24), 1), 24 * 90)
    const rows = await query(
      `SELECT model, prompt_tokens, completion_tokens, input_cached_read, input_cache_write,
              cost_usd_micros, rate_card_version, status
         FROM usage_events
        WHERE created_at > now() - ($1 || ' hours')::interval
        ORDER BY created_at DESC`,
      [String(hours)]
    )
    const rates = await loadRates()
    const report = summarize(rows.rows as any, rates, env.platformMarginPct)
    return c.json({ ok: true, window_hours: hours, rate_card_version: process.env.RATE_CARD_VERSION || 'catalog-2026-11', ...report })
  })

  app.post('/api/admin/credit', async (c) => {
    if (c.req.header('x-master-key') !== env.masterKey) return c.json({ error: { message: 'Forbidden', type: 'auth', code: 403 } }, 403)
    const body = await c.req.json().catch(() => null)
    const wallet = String(body?.wallet || '').toLowerCase()
    const amount = Math.floor(Number(body?.amount_usd_micros))
    const reason = String(body?.reason || 'manual-credit').slice(0, 120)
    if (!/^0x[0-9a-f]{40}$/.test(wallet) || !Number.isFinite(amount) || amount <= 0 || amount > 10_000_000_000) {
      return c.json({ error: { message: 'Invalid wallet or amount_usd_micros', type: 'invalid', code: 400 } }, 400)
    }
    const user = await one('SELECT id FROM users WHERE wallet = $1', [wallet])
    if (!user) return c.json({ error: { message: 'User not found (must sign in first)', type: 'invalid', code: 404 } }, 404)
    await adjustCredit(user.id, amount, reason)
    return c.json({ ok: true, wallet, credited_usd_micros: amount, balance_usd_micros: await getBalanceMicros(user.id) })
  })

  /**
   * POST /api/admin/agents/audit — read the team's recent working log, raise deduplicated alerts,
   * and optionally hand the worst findings to HERMES as a bounded remediation brief.
   */
  app.post('/api/admin/agents/audit', async (c) => {
    if (c.req.header('x-master-key') !== env.masterKey) return c.json({ error: { message: 'Forbidden', type: 'auth', code: 403 } }, 403)
    const body = await c.req.json().catch(() => ({}))
    const { auditAgents } = await import('../agents/monitor.js')
    const result = await auditAgents({
      hours: Number(body?.hours ?? 24),
      dispatch: body?.dispatch === true,
      hermesId: 'tdt_hermes',
    })
    return c.json({ ok: true, ...result })
  })

  /** GET /api/admin/agents/alerts — the alert history, newest first. */
  app.get('/api/admin/agents/alerts', async (c) => {
    if (c.req.header('x-master-key') !== env.masterKey) return c.json({ error: { message: 'Forbidden', type: 'auth', code: 403 } }, 403)
    const open = c.req.query('open') === '1'
    const rows = await query(
      `SELECT id, code, severity, agent_id, run_id, summary, dispatch_run_id, created_at, acknowledged_at
         FROM agent_alerts ${open ? 'WHERE acknowledged_at IS NULL' : ''}
        ORDER BY created_at DESC LIMIT 200`
    )
    return c.json({ ok: true, alerts: (rows as any).rows ?? [] })
  })

  /** PATCH /api/admin/agents/alerts/:id — acknowledge, so the same condition stops shouting. */
  app.patch('/api/admin/agents/alerts/:id', async (c) => {
    if (c.req.header('x-master-key') !== env.masterKey) return c.json({ error: { message: 'Forbidden', type: 'auth', code: 403 } }, 403)
    const row = await one(`UPDATE agent_alerts SET acknowledged_at = now() WHERE id = $1 RETURNING id, acknowledged_at`, [c.req.param('id')])
    if (!row) return c.json({ error: { message: 'Alert not found', type: 'invalid', code: 404 } }, 404)
    return c.json({ ok: true, ...row })
  })

  /**
   * GET /api/admin/agents/scorecard?hours=168 — is the team improving, measured from the ledger.
   * Measures that the ledger cannot support come back as not_measurable with the reason, never as a
   * flattering zero. There is deliberately no volume figure here.
   */
  app.get('/api/admin/agents/scorecard', async (c) => {
    if (c.req.header('x-master-key') !== env.masterKey) return c.json({ error: { message: 'Forbidden', type: 'auth', code: 403 } }, 403)
    const { scorecardReport } = await import('../agents/scorecard.js')
    // A non-numeric window must fall back to the documented default rather than to 24.
    const raw = Number(c.req.query('hours'))
    const hours = Number.isFinite(raw) && raw > 0 ? raw : 168
    return c.json({ ok: true, ...(await scorecardReport(hours)) })
  })

  // ---- Model catalog management ----

  const MODEL_PROVIDERS = ['openai', 'anthropic', 'openai-compatible', 'mock']

  /** Master key (ops scripts) or an admin-role session (dashboard) may edit the catalog. The
   *  session token carries a role snapshot, so the current role is re-read from the users table:
   *  demoting an admin revokes catalog access on their next request, not in seven days. */
  async function isCatalogAdmin(c: Context<AppEnv>): Promise<boolean> {
    if (c.req.header('x-master-key') === env.masterKey) return true
    const user = await readSession(c)
    if (!user) return false
    const row = await one('SELECT role FROM users WHERE id = $1', [user.id])
    return row?.role === 'admin'
  }

  const forbidden = (c: Context<AppEnv>) =>
    c.json({ error: { message: 'Forbidden', type: 'auth', code: 403 } }, 403)

  const badRequest = (c: Context<AppEnv>, message: string) =>
    c.json({ error: { message, type: 'invalid_request', code: 400 } }, 400)

  /**
   * Validate one complete catalog row (PATCH merges the request over the stored row first,
   * so provider-dependent rules like base_url see the final state). Returns the checked
   * fields and an error message (empty string when valid).
   */
  async function validateModelFields(
    body: any,
    { requirePrices = false, existing = undefined }: { requirePrices?: boolean; existing?: { base_url?: string | null } } = {}
  ): Promise<{ values: Record<string, unknown>; error: string }> {
    const values: Record<string, unknown> = {}

    const model = String(body.model ?? '').trim()
    if (!model || model.length > 200) return { values, error: 'model must be a non-empty id of at most 200 characters' }
    values.model = model

    const provider = String(body.provider ?? '').trim()
    if (!MODEL_PROVIDERS.includes(provider)) {
      return { values, error: `provider must be one of: ${MODEL_PROVIDERS.join(', ')}` }
    }
    values.provider = provider

    const upstream = String(body.upstream_model ?? '').trim()
    if (!upstream || upstream.length > 200) return { values, error: 'upstream_model must be a non-empty id of at most 200 characters' }
    values.upstream_model = upstream
    if (body.base_url !== undefined) {
      const raw = String(body.base_url ?? '').trim()
      if (raw) {
        // Only https is accepted: the upstream request carries a Bearer key, so plain http
        // would send it unencrypted. A bare host is normalized to https. The stored value
        // is the validated absolute URL, so the provider never fetches a relative path.
        const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw)
        if (hasScheme && !/^https:\/\//i.test(raw)) {
          return { values, error: 'base_url must be an https URL' }
        }
        try {
          const validated = await assertPublicUrl(hasScheme ? raw : `https://${raw}`)
          values.base_url = validated.url.href
        } catch (e: any) {
          return { values, error: `base_url refused: ${e?.message || 'not a public https URL'}` }
        }
      } else {
        values.base_url = null
      }
    }
    // The openai-compatible rule sees the final state: an unchanged base_url comes from the
    // stored row on PATCH, so an untouched URL is never re-resolved or re-validated.
    const effectiveBaseUrl = body.base_url !== undefined ? values.base_url : existing?.base_url
    if (provider === 'openai-compatible' && !effectiveBaseUrl) {
      return { values, error: 'base_url is required for openai-compatible providers' }
    }
    for (const field of ['price_in_1m_usd_micros', 'price_out_1m_usd_micros'] as const) {
      const v = body[field]
      if (v === undefined) continue
      // Only a JSON number or a plain digit string coerces. `Number(v)` alone would
      // silently turn `false`, arrays, hex strings or whitespace into a price.
      const price = typeof v === 'number' ? v : typeof v === 'string' && /^\d+$/.test(v.trim()) ? Number(v) : NaN
      if (!Number.isInteger(price) || price < 0 || price > 1e15) {
        return { values, error: `${field} must be a non-negative integer (USD micros per 1M tokens)` }
      }
      values[field] = price
    }
    if (requirePrices && (values.price_in_1m_usd_micros === undefined || values.price_out_1m_usd_micros === undefined)) {
      return { values, error: 'price_in_1m_usd_micros and price_out_1m_usd_micros are required (USD micros per 1M tokens)' }
    }
    if (body.enabled !== undefined) {
      if (typeof body.enabled !== 'boolean') return { values, error: 'enabled must be a boolean' }
      values.enabled = body.enabled
    }
    return { values, error: '' }
  }

  /** A JSON body that parses but is not an object (e.g. `null`) must be a 400, not a 500. */
  async function readJsonObject(c: Context<AppEnv>): Promise<Record<string, any> | null> {
    const raw = await c.req.json().catch(() => null)
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, any>) : null
  }

  /** GET /api/admin/models — every catalog row, including disabled ones and agent usage. */
  app.get('/api/admin/models', async (c) => {
    if (!(await isCatalogAdmin(c))) return forbidden(c)
    const res = await query(
      `SELECT m.model, m.provider, m.upstream_model, m.base_url,
              m.price_in_1m_usd_micros, m.price_out_1m_usd_micros, m.enabled,
              (SELECT COUNT(*)::int FROM agents a WHERE a.model = m.model AND a.status != 'deleted') AS agent_count
         FROM models_catalog m
        ORDER BY m.enabled DESC, m.model ASC`
    )
    const models = (res.rows as any[]).map((r) => ({
      ...r,
      base_url: r.base_url ?? null,
      price_in_1m_usd_micros: Number(r.price_in_1m_usd_micros),
      price_out_1m_usd_micros: Number(r.price_out_1m_usd_micros),
      agent_count: Number(r.agent_count),
    }))
    return c.json({ models })
  })

  /**
   * POST /api/admin/models — add a model to the catalog.
   * Body: { model, provider, upstream_model, base_url?, price_in_1m_usd_micros, price_out_1m_usd_micros, enabled? }.
   */
  app.post('/api/admin/models', async (c) => {
    if (!(await isCatalogAdmin(c))) return forbidden(c)
    const body = await readJsonObject(c)
    if (!body) return badRequest(c, 'Body must be a JSON object')
    const { values, error } = await validateModelFields(body, { requirePrices: true })
    if (error) return badRequest(c, error)
    const row = await one(
      `INSERT INTO models_catalog (model, provider, upstream_model, base_url, price_in_1m_usd_micros, price_out_1m_usd_micros, enabled)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (model) DO NOTHING
       RETURNING *`,
      [
        values.model,
        values.provider,
        values.upstream_model,
        values.base_url ?? null,
        values.price_in_1m_usd_micros,
        values.price_out_1m_usd_micros,
        values.enabled ?? true,
      ]
    )
    if (!row) return c.json({ error: { message: 'Model already exists', type: 'conflict', code: 409 } }, 409)
    await query('DELETE FROM models_catalog_tombstones WHERE model = $1', [values.model])
    invalidateModelCache()
    return c.json({ ok: true, model: row })
  })

  /**
   * PATCH /api/admin/models/:model — edit prices, upstream id, base_url, provider or enabled.
   * Only the supplied fields change.
   */
  app.patch('/api/admin/models/:model', async (c) => {
    if (!(await isCatalogAdmin(c))) return forbidden(c)
    const body = await readJsonObject(c)
    if (!body) return badRequest(c, 'Body must be a JSON object')
    const existing = await one('SELECT * FROM models_catalog WHERE model = $1', [c.req.param('model')])
    if (!existing) return c.json({ error: { message: 'Model not found', type: 'not_found', code: 404 } }, 404)
    // A provider change resets the endpoint unless the request supplies one: keeping the old
    // URL would send the new provider's platform key to the previous host. An untouched
    // base_url stays out of the merged object so its DNS check does not run again.
    const providerChanging = body.provider != null && body.provider !== existing.provider
    const merged = {
      model: existing.model,
      provider: body.provider ?? existing.provider,
      upstream_model: body.upstream_model ?? existing.upstream_model,
      base_url: body.base_url !== undefined ? body.base_url : providerChanging ? null : undefined,
      price_in_1m_usd_micros: body.price_in_1m_usd_micros ?? existing.price_in_1m_usd_micros,
      price_out_1m_usd_micros: body.price_out_1m_usd_micros ?? existing.price_out_1m_usd_micros,
      enabled: body.enabled !== undefined ? body.enabled : existing.enabled,
    }
    const { values, error } = await validateModelFields(merged, { existing })
    if (error) return badRequest(c, error)
    const keys = Object.keys(values).filter((k) => k !== 'model')
    const sets = keys.map((k, i) => `${k} = $${i + 2}`).join(', ')
    const args = keys.map((k) => values[k])
    const row = await one(
      `UPDATE models_catalog SET ${sets} WHERE model = $1 RETURNING *`,
      [c.req.param('model'), ...args]
    )
    invalidateModelCache()
    return c.json({ ok: true, model: row })
  })

  /**
   * DELETE /api/admin/models/:model — remove a catalog row. A model an agent still points at
   * is refused, because that agent would stop resolving on its next run.
   */
  app.delete('/api/admin/models/:model', async (c) => {
    if (!(await isCatalogAdmin(c))) return forbidden(c)
    const model = c.req.param('model')
    const used = await one("SELECT COUNT(*)::int AS n FROM agents WHERE model = $1 AND status != 'deleted'", [model])
    if (Number(used?.n ?? 0) > 0) {
      return c.json({ error: { message: `Model is referenced by ${used?.n} agent(s); disable it instead`, type: 'conflict', code: 409 } }, 409)
    }
    // Row removal and its tombstone commit together: a half-done delete would resurrect the
    // model on the next cold start, because the seed skips only tombstoned ids.
    const row = await tx(async (q) => {
      const r = await q('DELETE FROM models_catalog WHERE model = $1 RETURNING model', [model])
      if (!r.rows[0]) return null
      await q('INSERT INTO models_catalog_tombstones (model) VALUES ($1) ON CONFLICT (model) DO NOTHING', [model])
      return r.rows[0]
    })
    if (!row) return c.json({ error: { message: 'Model not found', type: 'not_found', code: 404 } }, 404)
    invalidateModelCache()
    return c.json({ ok: true, model })
  })

  /**
   * GET /api/admin/provider-keys — the shape of every platform key pool: provider name, pool
   * size and per-key RPM quota. Deliberately no key material, not even a prefix.
   */
  app.get('/api/admin/provider-keys', async (c) => {
    if (c.req.header('x-master-key') !== env.masterKey) return c.json({ error: { message: 'Forbidden', type: 'auth', code: 403 } }, 403)
    const names = new Set<string>([
      ...Object.keys(env.providerKeys),
      ...Object.keys(env.providerKeyPools),
    ])
    const providers = [...names].sort().map((name) => ({
      provider: name,
      pool_size: providerKeyPool(name).length,
      rpm_per_key: env.providerKeyRpm[name] ?? null,
    }))
    return c.json({ providers })
  })
}
