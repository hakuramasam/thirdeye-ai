import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { providerKeyNameFromBaseUrl } from '../src/providers/provider-name.js'

describe('provider key naming', () => {
  it('normalizes the Hugging Face router hostname to the canonical provider key', () => {
    assert.equal(providerKeyNameFromBaseUrl('https://router.huggingface.co/v1', 'custom'), 'huggingface')
  })

  it('normalizes the Hugging Face router hostname without a scheme', () => {
    assert.equal(providerKeyNameFromBaseUrl('router.huggingface.co/v1', 'custom'), 'huggingface')
  })

  it('preserves existing hostname-derived names for other OpenAI-compatible providers', () => {
    assert.equal(providerKeyNameFromBaseUrl('https://api.groq.com/openai/v1', 'custom'), 'groq')
    assert.equal(providerKeyNameFromBaseUrl('https://api.deepseek.com/v1', 'custom'), 'deepseek')
  })

  it('falls back to the catalogue provider when the base URL is invalid or absent', () => {
    assert.equal(providerKeyNameFromBaseUrl('://not a url', 'custom-provider'), 'custom-provider')
    assert.equal(providerKeyNameFromBaseUrl('', 'custom-provider'), 'custom-provider')
  })
})
