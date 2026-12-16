import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createCrynuxAsClient, normalizeCrynuxBaseUrl } from '../src/providers/crynux-as.js'

describe('Crynux AS provider adapter', () => {
  it('normalizes the API base URL without retaining endpoint tokens in diagnostics', () => {
    assert.equal(
      normalizeCrynuxBaseUrl('https://api.crynux-as.xyz/api/project-token/v1/'),
      'https://api.crynux-as.xyz/api/project-token/v1'
    )
  })

  it('sends OpenAI-compatible chat requests with bearer auth and normalizes usage', async () => {
    let captured: { url: string; authorization: string | null; body: any } | undefined
    const client = createCrynuxAsClient({
      baseUrl: 'https://api.crynux-as.xyz/api/test-endpoint/v1',
      apiKey: 'test-only-secret',
      fetchImpl: async (input, init) => {
        captured = {
          url: String(input),
          authorization: new Headers(init?.headers).get('authorization'),
          body: JSON.parse(String(init?.body)),
        }
        return new Response(JSON.stringify({
          id: 'crynux-test-1',
          choices: [{ message: { role: 'assistant', content: 'hello' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      },
    })

    const result = await client.chatCompletions({
      model: 'Qwen/Qwen3.5-9B',
      messages: [{ role: 'user', content: 'hello' }],
    })

    assert.equal(captured?.url, 'https://api.crynux-as.xyz/api/test-endpoint/v1/chat/completions')
    assert.equal(captured?.authorization, 'Bearer test-only-secret')
    assert.equal(captured?.body.model, 'Qwen/Qwen3.5-9B')
    assert.equal(result.id, 'crynux-test-1')
    assert.equal(result.usage.total_tokens, 5)
  })

  it('preserves OpenAI-compatible tool calls for the gateway billing and response path', async () => {
    const client = createCrynuxAsClient({
      baseUrl: 'https://api.crynux-as.xyz/api/test-endpoint/v1',
      apiKey: 'test-only-secret',
      fetchImpl: async () => new Response(JSON.stringify({
        id: 'crynux-tool-1',
        choices: [{ message: {
          role: 'assistant',
          content: null,
          tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{"q":"x"}' } }],
        }, finish_reason: 'tool_calls' }],
        usage: { prompt_tokens: 4, completion_tokens: 3 },
      }), { status: 200, headers: { 'content-type': 'application/json' } }),
    })
    const result = await client.chatCompletions({ model: 'test-model', messages: [] })
    assert.equal(result.tool_calls?.[0]?.function?.name, 'lookup')
    assert.equal(result.prompt_tokens, 4)
    assert.equal(result.completion_tokens, 3)
  })

  it('rejects missing credentials before making a network request', async () => {
    let called = false
    const client = createCrynuxAsClient({
      baseUrl: 'https://api.crynux-as.xyz/api/test-endpoint/v1',
      apiKey: '',
      fetchImpl: async () => {
        called = true
        return new Response('{}')
      },
    })
    await assert.rejects(() => client.chatCompletions({
      model: 'Qwen/Qwen3.5-9B',
      messages: [{ role: 'user', content: 'hello' }],
    }), /credential/i)
    assert.equal(called, false)
  })

  it('does not include credentials in upstream error messages', async () => {
    const client = createCrynuxAsClient({
      baseUrl: 'https://api.crynux-as.xyz/api/test-endpoint/v1',
      apiKey: 'test-only-secret',
      fetchImpl: async () => new Response('provider unavailable', { status: 503 }),
    })
    await assert.rejects(
      () => client.chatCompletions({ model: 'Qwen/Qwen3.5-9B', messages: [] }),
      (error: any) => {
        assert.equal(error.status, 503)
        assert.equal(String(error.message).includes('test-only-secret'), false)
        return true
      }
    )
  })
})
