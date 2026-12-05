process.env.PGLITE_DIR = 'memory://'
delete process.env.DATABASE_URL

import assert from 'node:assert/strict'
import { test } from 'node:test'

const { migrate, query, one } = await import('../src/db/index.js')
const { Hono } = await import('hono')
const { registerAdminRoutes } = await import('../src/routes/admin.js')
const { createSessionToken } = await import('../src/lib/session.js')
const { getModelRow } = await import('../src/providers/index.js')

const MASTER = 'thirdeye-dev-master-key'
const KEY = { 'x-master-key': MASTER }

test('Admin model catalog management', async (t) => {
  await migrate()

  const app = new Hono()
  registerAdminRoutes(app as any)

  const { randomUUID } = await import('node:crypto')
  const adminUser = { id: randomUUID(), wallet: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', role: 'admin', created_at: '' }
  const plainUser = { id: randomUUID(), wallet: '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', role: 'user', created_at: '' }
  await query('INSERT INTO users (id, wallet, role) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [adminUser.id, adminUser.wallet, 'admin'])
  await query('INSERT INTO users (id, wallet, role) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [plainUser.id, plainUser.wallet, 'user'])
  const adminToken = await createSessionToken(adminUser)
  const plainToken = await createSessionToken(plainUser)

  await t.test('rejects requests without master key or admin session', async () => {
    const res = await app.request('/api/admin/models', { method: 'GET' })
    assert.equal(res.status, 403)
    const resPlain = await app.request('/api/admin/models', {
      method: 'GET',
      headers: { cookie: `thirdeye_session=${plainToken}` },
    })
    assert.equal(resPlain.status, 403)
  })

  await t.test('accepts an admin-role session without master key', async () => {
    const res = await app.request('/api/admin/models', {
      method: 'GET',
      headers: { cookie: `thirdeye_session=${adminToken}` },
    })
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.ok(Array.isArray(body.models))
    assert.ok(body.models.some((m: any) => m.model === 'thirdeye-mock'))
  })

  await t.test('creates a model and lists it', async () => {
    const res = await app.request('/api/admin/models', {
      method: 'POST',
      headers: KEY,
      body: JSON.stringify({
        model: 'test-groq-model',
        provider: 'openai-compatible',
        upstream_model: 'test/upstream-1',
        base_url: 'https://api.groq.com/openai/v1',
        price_in_1m_usd_micros: 100000,
        price_out_1m_usd_micros: 500000,
      }),
    })
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.ok, true)
    assert.equal(body.model.enabled, true)

    const list = await app.request('/api/admin/models', { headers: KEY })
    const rows = (await list.json()).models
    const row = rows.find((m: any) => m.model === 'test-groq-model')
    assert.ok(row)
    assert.equal(row.provider, 'openai-compatible')
    assert.equal(row.price_in_1m_usd_micros, 100000)
    assert.equal(row.agent_count, 0)
  })

  await t.test('rejects a duplicate model id', async () => {
    const res = await app.request('/api/admin/models', {
      method: 'POST',
      headers: KEY,
      body: JSON.stringify({ model: 'test-groq-model', provider: 'openai', upstream_model: 'x' }),
    })
    assert.equal(res.status, 409)
  })

  await t.test('requires base_url for openai-compatible providers', async () => {
    const res = await app.request('/api/admin/models', {
      method: 'POST',
      headers: KEY,
      body: JSON.stringify({ model: 'no-base-url', provider: 'openai-compatible', upstream_model: 'x' }),
    })
    assert.equal(res.status, 400)
    const body = await res.json()
    assert.match(body.error.message, /base_url/)
  })

  await t.test('rejects negative or non-integer prices and unknown providers', async () => {
    const bad = await app.request('/api/admin/models', {
      method: 'POST',
      headers: KEY,
      body: JSON.stringify({ model: 'bad-price', provider: 'openai', upstream_model: 'x', price_in_1m_usd_micros: -1 }),
    })
    assert.equal(bad.status, 400)
    const frac = await app.request('/api/admin/models', {
      method: 'POST',
      headers: KEY,
      body: JSON.stringify({ model: 'bad-price', provider: 'openai', upstream_model: 'x', price_out_1m_usd_micros: 1.5 }),
    })
    assert.equal(frac.status, 400)
    const prov = await app.request('/api/admin/models', {
      method: 'POST',
      headers: KEY,
      body: JSON.stringify({ model: 'bad-price', provider: 'azure', upstream_model: 'x' }),
    })
    assert.equal(prov.status, 400)
  })

  await t.test('patch merges over the stored row and validates the merged state', async () => {
    const priceOnly = await app.request('/api/admin/models/test-groq-model', {
      method: 'PATCH',
      headers: KEY,
      body: JSON.stringify({ price_in_1m_usd_micros: 123456 }),
    })
    assert.equal(priceOnly.status, 200)
    const after = await one('SELECT * FROM models_catalog WHERE model = $1', ['test-groq-model'])
    assert.equal(Number(after.price_in_1m_usd_micros), 123456)
    assert.equal(after.provider, 'openai-compatible')
    assert.equal(after.base_url, 'https://api.groq.com/openai/v1')

    const keepUrl = await app.request('/api/admin/models/test-groq-model', {
      method: 'PATCH',
      headers: KEY,
      body: JSON.stringify({ provider: 'openai-compatible' }),
    })
    assert.equal(keepUrl.status, 200)

    const missing = await app.request('/api/admin/models/does-not-exist', {
      method: 'PATCH',
      headers: KEY,
      body: JSON.stringify({ enabled: false }),
    })
    assert.equal(missing.status, 404)

    const noFields = await app.request('/api/admin/models/test-groq-model', {
      method: 'PATCH',
      headers: KEY,
      body: JSON.stringify({}),
    })
    assert.equal(noFields.status, 200)
    const unchanged = await one('SELECT * FROM models_catalog WHERE model = $1', ['test-groq-model'])
    assert.equal(Number(unchanged.price_in_1m_usd_micros), 123456)
  })

  await t.test('disabling a model invalidates the cached row so callers see enabled=false', async () => {
    const before = await getModelRow('test-groq-model')
    assert.ok(before?.enabled, 'row resolves as enabled')

    const res = await app.request('/api/admin/models/test-groq-model', {
      method: 'PATCH',
      headers: KEY,
      body: JSON.stringify({ enabled: false }),
    })
    assert.equal(res.status, 200)
    assert.equal((await res.json()).model.enabled, false)

    const after = await getModelRow('test-groq-model')
    assert.equal(after?.enabled, false, 'cache was invalidated and the fresh row is disabled')
  })

  await t.test('delete is refused while an agent references the model', async () => {
    await query(
      `INSERT INTO agents (id, user_id, name, system_prompt, model) VALUES ($1, $2, 'ref', 'p', 'test-groq-model')`,
      ['agent-ref-model', plainUser.id]
    )
    const blocked = await app.request('/api/admin/models/test-groq-model', { method: 'DELETE', headers: KEY })
    assert.equal(blocked.status, 409)
    assert.match((await blocked.json()).error.message, /agent/)

    await query('DELETE FROM agents WHERE id = $1', ['agent-ref-model'])
    const res = await app.request('/api/admin/models/test-groq-model', { method: 'DELETE', headers: KEY })
    assert.equal(res.status, 200)
    const gone = await one('SELECT * FROM models_catalog WHERE model = $1', ['test-groq-model'])
    assert.equal(gone, null)

    const repeat = await app.request('/api/admin/models/test-groq-model', { method: 'DELETE', headers: KEY })
    assert.equal(repeat.status, 404)
  })
})
