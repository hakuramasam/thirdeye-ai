process.env.PGLITE_DIR = 'memory://'
delete process.env.DATABASE_URL
delete process.env.PREVIEW_DATABASE_URL
process.env.MASTER_KEY = 'test-master-key'

process.env.PROV_TESTPROV_API_KEY = 'single-key'
process.env.PROV_POOLPROV_API_KEYS = 'key-a, key-b ,key-c,'
process.env.PROV_POOLPROV_API_KEY = 'key-a'
process.env.PROV_POOLPROV_RPM = '1'
process.env.PROV_STRICTPROV_API_KEYS = 'only-key,second-key'
process.env.PROV_STRICTPROV_RPM = '1'
delete process.env.PROV_OPENAI_API_KEY
process.env.PROV_OPENAI_API_KEYS = 'openai-key-one,openai-key-two'
process.env.PROV_OPENAI_RPM = '1'
process.env.PROV_HASHPROV_API_KEYS = 'hash-key'
process.env.PROV_HASHPROV_RPM = '1'

import assert from 'node:assert/strict'
import { test } from 'node:test'

const { providerKeyPool, pickProviderKey } = await import('../src/lib/keypool.js')
const { migrate } = await import('../src/db/index.js')

test('Provider key pool', async (t) => {
  await migrate()

  await t.test('single key still resolves as a one-key pool', () => {
    assert.deepEqual(providerKeyPool('testprov'), ['single-key'])
  })

  await t.test('unknown provider has an empty pool', () => {
    assert.deepEqual(providerKeyPool('nope'), [])
  })

  await t.test('pool env trims entries, drops empties and merges the single key without duplicates', () => {
    assert.deepEqual(providerKeyPool('poolprov'), ['key-a', 'key-b', 'key-c'])
  })

  await t.test('round-robin spreads picks across the pool', async () => {
    const picks: number[] = []
    for (let i = 0; i < 3; i++) {
      const pick = await pickProviderKey('poolprov')
      assert.ok(pick.ok)
      if (pick.ok) picks.push(pick.slot)
    }
    assert.deepEqual(picks.sort(), [0, 1, 2])
  })

  await t.test('an exhausted key is skipped and the pool drains to a 429 state', async () => {
    const first = await pickProviderKey('strictprov')
    assert.ok(first.ok)
    if (first.ok) assert.equal(first.key, 'only-key')

    const second = await pickProviderKey('strictprov')
    assert.ok(second.ok, 'the exhausted first key is skipped, not returned')
    if (second.ok) assert.equal(second.key, 'second-key')

    const third = await pickProviderKey('strictprov')
    assert.ok(!third.ok, 'with both keys drained the pick reports exhausted')
    if (!third.ok) {
      assert.equal(third.reason, 'exhausted')
      assert.ok(third.retry_after_seconds > 0 && third.retry_after_seconds <= 60)
    }
  })

  await t.test('an empty pool reports empty, not exhausted', async () => {
    const pick = await pickProviderKey('nope')
    assert.ok(!pick.ok)
    if (!pick.ok) assert.equal(pick.reason, 'empty')
  })

  await t.test('the quota bucket follows the key material, not its position', async () => {
    const { checkBucketLimit } = await import('../src/lib/ratelimit.js')
    const { createHash } = await import('node:crypto')
    const expected = createHash('sha256').update('hash-key').digest('hex').slice(0, 16)
    const pick = await pickProviderKey('hashprov')
    assert.ok(pick.ok)
    if (pick.ok) {
      assert.equal(pick.key, 'hash-key')
      const drained = await checkBucketLimit(`provkey:hashprov:${expected}`, 1)
      assert.ok(!drained.ok, 'the pick consumed the bucket bound to this key, not to slot 0')
    }
  })

  await t.test('a drained pool answers the gateway 429 with a matching Retry-After header', async (t) => {
    // The fixed window is wall-clock: straddling a minute boundary would reset a key mid-test.
    if (59 - new Date().getUTCSeconds() < 5) return t.skip('too close to the minute boundary')
    const { Hono } = await import('hono')
    const { registerV1Routes } = await import('../src/routes/v1.js')
    const { createApiKey } = await import('../src/lib/keys.js')
    const { newId } = await import('../src/lib/env.js')
    const { query } = await import('../src/db/index.js')
    const userId = 'user_' + newId()
    await query('INSERT INTO users (id, wallet) VALUES ($1, $2)', [userId, '0x' + newId().padEnd(40, '0')])
    const { secret } = await createApiKey(userId, 'pool-gateway', 600, 250000)
    await query(
      `INSERT INTO models_catalog (model, provider, upstream_model, base_url, price_in_1m_usd_micros, price_out_1m_usd_micros)
       VALUES ('pool-429-model', 'openai', 'unused-never-called', 'http://127.0.0.1:1', 0, 0)
       ON CONFLICT (model) DO NOTHING`
    )
    const app = new Hono()
    registerV1Routes(app as any)
    const call = () =>
      app.request('/api/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${secret}` },
        body: JSON.stringify({ model: 'pool-429-model', messages: [{ role: 'user', content: 'hi' }] }),
      })
    // The first two calls consume the pool and then fail against the unreachable endpoint;
    // the slot is spent before the upstream connect, which is what must produce the 429.
    const first = await call()
    assert.notEqual(first.status, 429)
    const second = await call()
    assert.notEqual(second.status, 429)
    const third = await call()
    assert.equal(third.status, 429, 'both pool keys are drained for this minute')
    const payload = await third.json()
    const expected = payload?.error?.retry_after_seconds
    assert.ok(Number.isInteger(expected) && expected > 0, 'the payload carries a positive retry_after_seconds')
    assert.equal(third.headers.get('retry-after'), String(expected))
  })

  await t.test('admin endpoint reports pool shapes without leaking key material', async () => {
    const { Hono } = await import('hono')
    const { registerAdminRoutes } = await import('../src/routes/admin.js')
    const app = new Hono()
    registerAdminRoutes(app as any)
    const res = await app.request('/api/admin/provider-keys', {
      headers: { 'x-master-key': process.env.MASTER_KEY || 'thirdeye-dev-master-key' },
    })
    assert.equal(res.status, 200)
    const raw = JSON.stringify(await res.json())
    assert.ok(raw.includes('"provider":"poolprov"'))
    assert.ok(raw.includes('"pool_size":3'))
    assert.ok(raw.includes('"rpm_per_key":1'))
    for (const secret of ['key-a', 'key-b', 'key-c', 'only-key', 'single-key']) {
      assert.ok(!raw.includes(secret), `response must not contain key material: ${secret}`)
    }
  })
})
