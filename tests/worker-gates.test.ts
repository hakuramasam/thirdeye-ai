import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { isBlockedStagingAction } from '../src/worker.js'

describe('Cloudflare staging API route gate', () => {
  it('allows only the explicit public read-only GET routes', () => {
    const allowed = [
      '/api/models/public',
      '/api/partner/capabilities',
      '/api/.well-known/agent-card.json',
      '/.well-known/agent-card.json',
    ]
    for (const path of allowed) {
      assert.equal(isBlockedStagingAction(new Request('https://staging.invalid' + path, { method: 'GET' }), path), false)
      assert.equal(isBlockedStagingAction(new Request('https://staging.invalid' + path, { method: 'HEAD' }), path), false)
    }
  })

  it('blocks writes even on otherwise public read-only routes', () => {
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      assert.equal(isBlockedStagingAction(new Request('https://staging.invalid/api/models/public', { method }), '/api/models/public'), true)
    }
  })

  it('blocks all non-allowlisted reads, including agent, inference and financial routes', () => {
    for (const path of [
      '/api/agents',
      '/api/agents/hermes/run',
      '/api/cron/agents',
      '/api/v1/chat/completions',
      '/api/v1/models',
      '/api/payments',
      '/api/credits',
      '/api/admin/feedback',
      '/api/stats/public',
    ]) {
      assert.equal(isBlockedStagingAction(new Request('https://staging.invalid' + path), path), true)
    }
  })

  it('allows CORS preflight without opening application mutations', () => {
    assert.equal(isBlockedStagingAction(new Request('https://staging.invalid/api/models/public', { method: 'OPTIONS' }), '/api/models/public'), false)
    assert.equal(isBlockedStagingAction(new Request('https://staging.invalid/api/credits', { method: 'OPTIONS' }), '/api/credits'), false)
  })
})
