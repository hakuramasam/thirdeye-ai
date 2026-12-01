import assert from 'node:assert/strict'
import { test } from 'node:test'

// Set the staging provider key before importing env.ts, which snapshots process.env at module load.
process.env.PROV_HUGGINGFACE_API_KEY = 'test-huggingface-key'

const { deriveProviderName } = await import('../src/providers/index.js')
const { env } = await import('../src/lib/env.js')
const { callOpenAIChat } = await import('../src/providers/openai.js')

test('Hugging Face Inference Providers use the stable huggingface credential namespace', () => {
  const model = {
    model: 'hf-compare/gpt-oss-20b',
    provider: 'huggingface',
    upstream_model: 'openai/gpt-oss-20b:cheapest',
    base_url: 'https://router.huggingface.co/v1',
    price_in_1m_usd_micros: 30000,
    price_out_1m_usd_micros: 130000,
    enabled: false,
  }
  assert.equal(deriveProviderName(model), 'huggingface')
})

test('dedicated Hugging Face endpoint models use the same stable credential namespace', () => {
  const model = {
    model: 'hf/dedicated-model',
    provider: 'huggingface',
    upstream_model: 'org/model',
    base_url: 'https://abc123.us-east-1.aws.endpoints.huggingface.cloud/v1',
    price_in_1m_usd_micros: 100000,
    price_out_1m_usd_micros: 200000,
    enabled: true,
  }
  assert.equal(deriveProviderName(model), 'huggingface')
})

test('PROV_HUGGINGFACE_API_KEY is resolved into the platform provider key map', () => {
  assert.equal(env.providerKeys.huggingface, 'test-huggingface-key')
})

test('OpenAI adapter routes a pinned Hugging Face model through the router URL', async () => {
  const originalFetch = globalThis.fetch
  let requestedUrl = ''
  let requestHeaders: HeadersInit | undefined
  let requestBody: any
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    requestedUrl = String(input)
    requestHeaders = init?.headers
    requestBody = JSON.parse(String(init?.body))
    return new Response(JSON.stringify({
      id: 'hf-test-request',
      choices: [{ message: { role: 'assistant', content: 'ok' } }],
      usage: { prompt_tokens: 12, completion_tokens: 2 },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }) as typeof fetch

  try {
    const result = await callOpenAIChat({
      baseUrl: 'https://router.huggingface.co/v1',
      apiKey: 'test-huggingface-key',
      params: {
        model: 'openai/gpt-oss-20b:cheapest',
        messages: [{ role: 'user', content: 'Reply with ok.' }],
        max_tokens: 16,
      },
    })
    assert.equal(requestedUrl, 'https://router.huggingface.co/v1/chat/completions')
    assert.equal(new Headers(requestHeaders).get('authorization'), 'Bearer test-huggingface-key')
    assert.equal(requestBody.model, 'openai/gpt-oss-20b:cheapest')
    assert.equal(requestBody.stream, false)
    assert.equal(result.content, 'ok')
    assert.equal(result.prompt_tokens, 12)
    assert.equal(result.completion_tokens, 2)
  } finally {
    globalThis.fetch = originalFetch
  }
})
