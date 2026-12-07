process.env.PGLITE_DIR = 'memory://'
delete process.env.DATABASE_URL
delete process.env.PREVIEW_DATABASE_URL
process.env.MASTER_KEY = 'test-master-key'

import assert from 'node:assert/strict'
import { test } from 'node:test'

const { migrate, applySchema, query, one } = await import('../src/db/index.js')
const { Hono } = await import('hono')
const { registerAdminRoutes } = await import('../src/routes/admin.js')
const { createSessionToken } = await import('../src/lib/session.js')
const { getModelRow } = await import('../src/providers/index.js')

const MASTER = 'test-master-key'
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
  const plainCookie = { cookie: `thirdeye_session=${plainToken}` }

  await t.test('rejects requests without master key or admin session', async () => {
    const res = await app.request('/api/admin/models', { method: 'GET' })
    assert.equal(res.status, 403)
    const resPlain = await app.request('/api/admin/models', {
      method: 'GET',
      headers: { cookie: `thirdeye_session=${plainToken}` },
    })
    assert.equal(resPlain.status, 403)
  })

  await t.test('plain-user sessions are rejected on every mutating endpoint', async () => {
    for (const [method, path] of [
      ['POST', '/api/admin/models'],
      ['PATCH', '/api/admin/models/thirdeye-mock'],
      ['DELETE', '/api/admin/models/thirdeye-mock'],
    ] as const) {
      const res = await app.request(path, { method, headers: plainCookie })
      assert.equal(res.status, 403, `${method} ${path} must refuse a plain user session`)
    }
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
        base_url: 'https://93.184.215.14/v1',
        price_in_1m_usd_micros: 100000,
        price_out_1m_usd_micros: 500000,
      }),
    })
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.ok, true)
    assert.equal(body.model.enabled, true)
    assert.equal(body.model.base_url, 'https://93.184.215.14/v1')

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
      body: JSON.stringify({ model: 'test-groq-model', provider: 'openai', upstream_model: 'x', price_in_1m_usd_micros: 0, price_out_1m_usd_micros: 0 }),
    })
    assert.equal(res.status, 409)
  })

  await t.test('requires base_url for openai-compatible providers', async () => {
    const res = await app.request('/api/admin/models', {
      method: 'POST',
      headers: KEY,
      body: JSON.stringify({ model: 'no-base-url', provider: 'openai-compatible', upstream_model: 'x', price_in_1m_usd_micros: 0, price_out_1m_usd_micros: 0 }),
    })
    assert.equal(res.status, 400)
    const body = await res.json()
    assert.match(body.error.message, /base_url/)
  })

  await t.test('base_url is normalized to an absolute https URL and private targets are refused', async () => {
    const bare = await app.request('/api/admin/models', {
      method: 'POST',
      headers: KEY,
      body: JSON.stringify({
        model: 'bare-host-model',
        provider: 'openai-compatible',
        upstream_model: 'x',
        base_url: '93.184.215.14/v1',
        price_in_1m_usd_micros: 0,
        price_out_1m_usd_micros: 0,
      }),
    })
    assert.equal(bare.status, 200)
    assert.equal((await bare.json()).model.base_url, 'https://93.184.215.14/v1')

    for (const bad of ['ftp://93.184.215.14/v1', 'http://93.184.215.14/v1', 'https://127.0.0.1:8080/v1', 'https://10.0.0.1/v1']) {
      const res = await app.request('/api/admin/models', {
        method: 'POST',
        headers: KEY,
        body: JSON.stringify({
          model: 'bad-url-model',
          provider: 'openai-compatible',
          upstream_model: 'x',
          base_url: bad,
          price_in_1m_usd_micros: 0,
          price_out_1m_usd_micros: 0,
        }),
      })
      assert.equal(res.status, 400, `base_url ${bad} must be refused`)
      assert.match((await res.json()).error.message, /base_url/)
    }
  })

  await t.test('prices are required and must be non-negative integers; enabled must be boolean', async () => {
    const missing = await app.request('/api/admin/models', {
      method: 'POST',
      headers: KEY,
      body: JSON.stringify({ model: 'bad-price', provider: 'openai', upstream_model: 'x' }),
    })
    assert.equal(missing.status, 400)
    assert.match((await missing.json()).error.message, /price/)

    for (const badPrice of [null, '', -1, 1.5, false, '0x10', [5]]) {
      const res = await app.request('/api/admin/models', {
        method: 'POST',
        headers: KEY,
        body: JSON.stringify({ model: 'bad-price', provider: 'openai', upstream_model: 'x', price_in_1m_usd_micros: badPrice, price_out_1m_usd_micros: 0 }),
      })
      assert.equal(res.status, 400, `price ${JSON.stringify(badPrice)} must be refused`)
    }

    const prov = await app.request('/api/admin/models', {
      method: 'POST',
      headers: KEY,
      body: JSON.stringify({ model: 'bad-price', provider: 'azure', upstream_model: 'x', price_in_1m_usd_micros: 0, price_out_1m_usd_micros: 0 }),
    })
    assert.equal(prov.status, 400)

    const enabled = await app.request('/api/admin/models', {
      method: 'POST',
      headers: KEY,
      body: JSON.stringify({ model: 'bad-price', provider: 'openai', upstream_model: 'x', price_in_1m_usd_micros: 0, price_out_1m_usd_micros: 0, enabled: 'true' }),
    })
    assert.equal(enabled.status, 400)
    assert.match((await enabled.json()).error.message, /enabled/)

    const nullBody = await app.request('/api/admin/models', { method: 'POST', headers: KEY, body: 'null' })
    assert.equal(nullBody.status, 400)
    const nullPatch = await app.request('/api/admin/models/thirdeye-mock', { method: 'PATCH', headers: KEY, body: 'null' })
    assert.equal(nullPatch.status, 400)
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
    assert.equal(after.base_url, 'https://93.184.215.14/v1')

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

  await t.test('a disabled model stops existing agents at run time', async () => {
    const { runAgent } = await import('../src/agents/runner.js')
    await query(
      `INSERT INTO agents (id, user_id, name, system_prompt, model) VALUES ($1, $2, 'disabled-user', 'p', 'test-groq-model')`,
      ['agent-disabled-model', plainUser.id]
    )
    const agent = await one('SELECT * FROM agents WHERE id = $1', ['agent-disabled-model'])
    const result = await runAgent(agent as any, 'hello', plainUser as any)
    assert.equal(result.status, 'error')
    assert.match(String(result.error), /disabled/)
    const run = await one('SELECT * FROM agent_runs WHERE agent_id = $1 ORDER BY created_at DESC LIMIT 1', ['agent-disabled-model'])
    assert.equal(run.status, 'error')
    assert.match(String(run.error), /disabled/)
    await query('DELETE FROM agent_runs WHERE agent_id = $1', ['agent-disabled-model'])
    await query('DELETE FROM agents WHERE id = $1', ['agent-disabled-model'])
  })

  await t.test('deleted models stay deleted across cold starts; the retired-model migration runs once', async () => {
    const del = await app.request('/api/admin/models/ministral-3b', { method: 'DELETE', headers: KEY })
    assert.equal(del.status, 200)
    const tomb = await one('SELECT model FROM models_catalog_tombstones WHERE model = $1', ['ministral-3b'])
    assert.equal(tomb?.model, 'ministral-3b', 'delete records a tombstone')

    await applySchema()
    const stillGone = await one('SELECT model FROM models_catalog WHERE model = $1', ['ministral-3b'])
    assert.ok(!stillGone, 'the seed must not resurrect a tombstoned model')

    const recreate = await app.request('/api/admin/models', {
      method: 'POST',
      headers: KEY,
      body: JSON.stringify({
        model: 'llama-3.3-70b',
        provider: 'openai-compatible',
        upstream_model: 'llama-3.3-70b',
        base_url: '93.184.215.14/v1',
        price_in_1m_usd_micros: 10,
        price_out_1m_usd_micros: 10,
      }),
    })
    assert.equal(recreate.status, 200)
    await applySchema()
    const kept = await one('SELECT model FROM models_catalog WHERE model = $1', ['llama-3.3-70b'])
    assert.ok(kept, 'a retired model re-created by an admin survives the next cold start')

    const back = await app.request('/api/admin/models', {
      method: 'POST',
      headers: KEY,
      body: JSON.stringify({
        model: 'ministral-3b',
        provider: 'openai-compatible',
        upstream_model: 'ministral-3b-latest',
        base_url: '93.184.215.14/v1',
        price_in_1m_usd_micros: 30000,
        price_out_1m_usd_micros: 90000,
      }),
    })
    assert.equal(back.status, 200)
    const cleared = await one('SELECT model FROM models_catalog_tombstones WHERE model = $1', ['ministral-3b'])
    assert.ok(!cleared, 're-creating a model clears its tombstone')
    await applySchema()
    const reseeded = await one('SELECT model FROM models_catalog WHERE model = $1', ['ministral-3b'])
    assert.ok(reseeded, 'with the tombstone cleared the seed restores the model again')
  })

  await t.test('a provider change clears base_url unless the request supplies one', async () => {
    const create = await app.request('/api/admin/models', {
      method: 'POST',
      headers: KEY,
      body: JSON.stringify({
        model: 'provider-switch-model',
        provider: 'openai-compatible',
        upstream_model: 'x',
        base_url: '93.184.215.14/v1',
        price_in_1m_usd_micros: 0,
        price_out_1m_usd_micros: 0,
      }),
    })
    assert.equal(create.status, 200)

    const switched = await app.request('/api/admin/models/provider-switch-model', {
      method: 'PATCH',
      headers: KEY,
      body: JSON.stringify({ provider: 'openai' }),
    })
    assert.equal(switched.status, 200)
    const row = await one('SELECT provider, base_url FROM models_catalog WHERE model = $1', ['provider-switch-model'])
    assert.equal(row.provider, 'openai')
    assert.equal(row.base_url, null, 'the old openai-compatible host must not keep receiving keys')

    const backNoUrl = await app.request('/api/admin/models/provider-switch-model', {
      method: 'PATCH',
      headers: KEY,
      body: JSON.stringify({ provider: 'openai-compatible' }),
    })
    assert.equal(backNoUrl.status, 400)
    assert.match((await backNoUrl.json()).error.message, /base_url/)

    const backWithUrl = await app.request('/api/admin/models/provider-switch-model', {
      method: 'PATCH',
      headers: KEY,
      body: JSON.stringify({ provider: 'openai-compatible', base_url: '93.184.215.14/v1' }),
    })
    assert.equal(backWithUrl.status, 200)
  })

  await t.test('a demoted admin loses catalog access on their next request', async () => {
    const res = await app.request('/api/admin/models', {
      method: 'GET',
      headers: { cookie: `thirdeye_session=${adminToken}` },
    })
    assert.equal(res.status, 200)
    await query("UPDATE users SET role = 'user' WHERE id = $1", [adminUser.id])
    try {
      const demoted = await app.request('/api/admin/models', {
        method: 'GET',
        headers: { cookie: `thirdeye_session=${adminToken}` },
      })
      assert.equal(demoted.status, 403, 'the token role snapshot must not outrank the stored role')
    } finally {
      await query("UPDATE users SET role = 'admin' WHERE id = $1", [adminUser.id])
    }
  })

  await t.test('delete is refused while an active agent references the model', async () => {
    await query(
      `INSERT INTO agents (id, user_id, name, system_prompt, model) VALUES ($1, $2, 'ref', 'p', 'test-groq-model')`,
      ['agent-ref-model', plainUser.id]
    )
    const blocked = await app.request('/api/admin/models/test-groq-model', { method: 'DELETE', headers: KEY })
    assert.equal(blocked.status, 409)
    assert.match((await blocked.json()).error.message, /agent/)

    await query(`UPDATE agents SET status = 'deleted' WHERE id = $1`, ['agent-ref-model'])
    const softDeleted = await app.request('/api/admin/models/test-groq-model', { method: 'DELETE', headers: KEY })
    assert.equal(softDeleted.status, 200, 'a soft-deleted agent must not block deletion')
    await query(`DELETE FROM agents WHERE id = $1`, ['agent-ref-model'])

    const repeat = await app.request('/api/admin/models/test-groq-model', { method: 'DELETE', headers: KEY })
    assert.equal(repeat.status, 404)
  })
})
