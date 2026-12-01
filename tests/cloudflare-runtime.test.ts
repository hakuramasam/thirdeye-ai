import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { runtimeDatabaseUrl, withDatabaseUrl } from '../src/lib/runtime-context.js'

describe('Cloudflare request-scoped database binding', () => {
  it('isolates concurrent request bindings without mutating process.env', async () => {
    const original = process.env.DATABASE_URL
    const [staging, production] = await Promise.all([
      withDatabaseUrl('postgres://staging', async () => {
        await Promise.resolve()
        return runtimeDatabaseUrl()
      }),
      withDatabaseUrl('postgres://production', async () => {
        await Promise.resolve()
        return runtimeDatabaseUrl()
      }),
    ])
    assert.equal(staging, 'postgres://staging')
    assert.equal(production, 'postgres://production')
    assert.equal(runtimeDatabaseUrl(), null)
    assert.equal(process.env.DATABASE_URL, original)
  })

  it('refuses an empty binding', () => {
    assert.throws(() => withDatabaseUrl('', () => undefined), /binding is empty/)
  })
})
