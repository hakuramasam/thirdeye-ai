import assert from 'node:assert/strict'
import { test } from 'node:test'
import { deriveProviderName } from '../src/providers/index.js'

test('Hugging Face endpoint models use the stable huggingface credential namespace', () => {
  const model = {
    model: 'hf/test-model',
    provider: 'huggingface',
    upstream_model: 'org/model',
    base_url: 'https://abc123.us-east-1.aws.endpoints.huggingface.cloud/v1',
    price_in_1m_usd_micros: 100000,
    price_out_1m_usd_micros: 200000,
    enabled: true,
  }
  assert.equal(deriveProviderName(model), 'huggingface')
})
