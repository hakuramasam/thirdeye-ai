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
