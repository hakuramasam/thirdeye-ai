process.env.PGLITE_DIR = 'memory://'
process.env.CRYNUX_AS_BASE_URL = 'https://api.crynux-as.xyz/api/test-endpoint/v1'
process.env.CRYNUX_AS_API_KEY = 'test-only-crynux-secret'

import assert from 'node:assert/strict'
import { test } from 'node:test'

const { migrate, query, one } = await import('../src/db/index.js')
const { Hono } = await import('hono')
const { registerV1Routes } = await import('../src/routes/v1.js')
const { createApiKey } = await import('../src/lib/keys.js')
const { newId } = await import('../src/lib/env.js')
const { adjustCredit, getBalanceMicros } = await import('../src/lib/billing.js')

test('Crynux AS inference is authenticated, metered, and charged through the gateway', async () => {
  await migrate()

  const userId = 'user_crynux_' + newId()
  await query('INSERT INTO users (id, wallet) VALUES ($1, $2)', [
    userId,
    '0x' + newId().padEnd(40, '0'),
  ])
  const { secret } = await createApiKey(userId, 'crynux-staging-test', 60, 250000)
  await adjustCredit(userId, 5_000_000, 'crynux-inference-test-funding')

  await query(
    `INSERT INTO models_catalog
       (model, provider, upstream_model, base_url, enabled, price_in_1m_usd_micros, price_out_1m_usd_micros)
     VALUES ('crynux-test-model', 'crynux-as', 'Qwen/Qwen3.5-9B', NULL, true, 10000000, 10000000)
     ON CONFLICT (model) DO UPDATE SET
       provider = 'crynux-as',
       upstream_model = 'Qwen/Qwen3.5-9B',
       base_url = NULL,
       enabled = true,
       price_in_1m_usd_micros = 10000000,
       price_out_1m_usd_micros = 10000000`,
    []
  )

  const originalFetch = globalThis.fetch
  let captured: { url: string; authorization: string | null; body: any } | undefined
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    captured = {
      url: String(input),
      authorization: new Headers(init?.headers).get('authorization'),
      body: JSON.parse(String(init?.body)),
    }
    return new Response(JSON.stringify({
      id: 'crynux-staging-mock-request',
      choices: [{
        message: { role: 'assistant', content: 'mocked Crynux response' },
        finish_reason: 'stop',
      }],
      usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
    }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof fetch

  try {
    const app = new Hono()
    registerV1Routes(app as any)

    const before = await getBalanceMicros(userId)
    const response = await app.request('/api/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${secret}`,
      },
      body: JSON.stringify({
        model: 'crynux-test-model',
        messages: [{ role: 'user', content: 'verify the staging billing path' }],
      }),
    })

    assert.equal(response.status, 200)
    assert.equal(response.headers.get('X-Thirdeye-Byok'), 'false')
    assert.equal(captured?.url, 'https://api.crynux-as.xyz/api/test-endpoint/v1/chat/completions')
    assert.equal(captured?.authorization, 'Bearer test-only-crynux-secret')
    assert.equal(captured?.body.model, 'Qwen/Qwen3.5-9B')

    const body = await response.json()
    assert.equal(body.choices[0].message.content, 'mocked Crynux response')
    assert.equal(body.usage.prompt_tokens, 10)
    assert.equal(body.usage.completion_tokens, 4)
    assert.equal(body.usage.provider_request_id, 'crynux-staging-mock-request')

    const usage = await one(
      'SELECT provider, status, prompt_tokens, completion_tokens, cost_usd_micros, provider_request_id FROM usage_events WHERE user_id = $1 AND model = $2',
      [userId, 'crynux-test-model']
    )
    assert.ok(usage)
    assert.equal(usage.provider, 'crynux-as')
    assert.equal(usage.status, '200')
    assert.equal(Number(usage.prompt_tokens), 10)
    assert.equal(Number(usage.completion_tokens), 4)
    assert.ok(Number(usage.cost_usd_micros) > 0)
    assert.equal(usage.provider_request_id, 'crynux-staging-mock-request')

    const debit = await one(
      "SELECT amount_usd_micros, kind FROM ledger WHERE user_id = $1 AND kind = 'usage' ORDER BY id DESC LIMIT 1",
      [userId]
    )
    assert.ok(debit)
    assert.ok(Number(debit.amount_usd_micros) < 0)
    assert.ok(before > await getBalanceMicros(userId), 'the measured provider usage must reduce the account balance')
  } finally {
    globalThis.fetch = originalFetch
  }
})
