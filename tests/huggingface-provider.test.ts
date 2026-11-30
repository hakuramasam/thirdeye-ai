import assert from 'node:assert/strict'
import { test } from 'node:test'

// Set the staging provider key before importing env.ts, which snapshots process.env at module load.
process.env.PROV_HUGGINGFACE_API_KEY = 'test-huggingface-key'

const { deriveProviderName } = await import('../src/providers/index.js')
const { env } = await import('../src/lib/env.js')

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

test('PROV_HUGGINGFACE_API_KEY is resolved into the platform provider key map', () => {
  assert.equal(env.providerKeys.huggingface, 'test-huggingface-key')
})
