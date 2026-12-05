process.env.PGLITE_DIR = 'memory://'
// Set before the env module loads: chains.ts registers the platform token at import time.
process.env.PLATFORM_TOKEN_ADDRESS = '0xA8A65A86E01D227Dbfd7C7a94d14344b33603df5'
process.env.PLATFORM_TOKEN_SYMBOL = 'THIRDEYE'
process.env.PLATFORM_TOKEN_DECIMALS = '18'
process.env.PLATFORM_TOKEN_BONUS_BPS = '1000'
process.env.PLATFORM_TOKEN_MAX_DEPOSIT_USD = '25'
process.env.PLATFORM_TOKEN_USD_RATE = '0.00008'

import { test } from 'node:test'
import assert from 'node:assert/strict'

// Dynamic imports: static ones hoist above the process.env setup, which would leave the
// platform token unregistered and make every assertion below meaningless.
const { getChain, platformTokenUsdMicros } = await import('../src/payments/chains.js')
const { valueDeposit } = await import('../src/payments/verify.js')
const { decideCredit } = await import('../src/lib/creditPolicy.js')

const THIRDEYE = '0xA8A65A86E01D227Dbfd7C7a94d14344b33603df5'
const RATE = 0.00008
const BONUS_BPS = 1000
const CAP_USD = 25

const oracle = () => {
  const token = getChain('base')!.tokens.find((t) => t.address.toLowerCase() === THIRDEYE.toLowerCase())!
  assert.ok(token.oracle, 'THIRDEYE must carry an oracle config')
  return token.oracle as { haircutBps: number; bonusBps?: number; maxDepositUsd: number }
}

const value = (tokens: number) =>
  valueDeposit({ symbol: 'THIRDEYE', oracle: oracle(), tokenAmount: tokens, priceUsd: RATE })

test('the published terms are the ones this suite asserts against', () => {
  const o = oracle()
  assert.equal(o.maxDepositUsd, CAP_USD)
  assert.equal(o.bonusBps, BONUS_BPS)
  assert.equal(o.haircutBps, 0, 'a platform-token deposit earns the bonus instead of a haircut')
})

test('100,000 THIRDEYE credits $8.80: $8.00 of value plus the 10% bonus', () => {
  const v = value(100_000)
  assert.equal(v.ok, true)
  if (!v.ok) return
  assert.equal(v.base_usd, 8)
  assert.equal(v.amount_usd_micros, 8_800_000)
  // The same amount valued through the other public path must agree, or the two disagree
  // about what a THIRDEYE is worth.
  assert.equal(platformTokenUsdMicros(100_000n * 10n ** 18n, 18), 8_800_000)
})

test('the credit decision accepts the policy-priced valuation unchanged', () => {
  const v = value(100_000)
  assert.equal(v.ok, true)
  if (!v.ok) return
  const d = decideCredit({
    chainSlug: 'base',
    token: THIRDEYE,
    oracleMicros: v.amount_usd_micros,
    policyPriced: true,
  })
  assert.equal(d.status, 'credited')
  assert.equal(d.creditMicros, 8_800_000)
})

test('a deposit worth exactly the cap is accepted, not refused by float drift', () => {
  // 312,500 THIRDEYE at $0.00008 is exactly $25. Multiplying two inexact floats can land a
  // hair above 25, which would refuse a deposit that is precisely at the published limit.
  const v = value(312_500)
  assert.equal(v.ok, true, 'the cap is a limit, not an exclusive bound')
  if (!v.ok) return
  assert.equal(v.amount_usd_micros, 27_500_000)
})

test('one dollar over the cap is refused rather than clamped', () => {
  const v = value(325_000) // $26 of value
  assert.equal(v.ok, false)
  if (v.ok) return
  assert.equal(v.code, 'deposit_too_large')
  assert.match(v.message, /THIRDEYE/)
  assert.match(v.message, /\$25/)
})

test('the cap is checked on value, so the bonus cannot walk past it', () => {
  // Value is $25, bonus lifts the credit to $27.50. Allowing that is the perk working.
  const atCap = value(312_500)
  assert.equal(atCap.ok, true)
  if (atCap.ok) assert.equal(atCap.amount_usd_micros, 27_500_000)

  // Value is $26, which the bonus would lift to $28.60. The bonus must not rescue it: the
  // check happens before the bonus is applied, on value alone.
  const over = value(325_000)
  assert.equal(over.ok, false)
})

test('the credited amount is floored to whole micro-dollars, never rounded up', () => {
  const v = value(12_345) // $0.9876 of value, $1.08636 credited
  assert.equal(v.ok, true)
  if (!v.ok) return
  assert.equal(v.amount_usd_micros, Math.floor(1.08636 * 1_000_000))
  assert.ok(Number.isInteger(v.amount_usd_micros))
})

test('dust and zero are refused instead of credited', () => {
  for (const tokens of [0, 1, 62]) {
    const v = value(tokens) // 62 THIRDEYE is about half a cent
    assert.equal(v.ok, false, `${tokens} THIRDEYE must not be credited`)
    if (!v.ok) assert.equal(v.code, 'zero_amount')
  }
})

test('a non-finite amount is refused rather than credited as NaN', () => {
  const v = value(Number.NaN)
  assert.equal(v.ok, false)
  if (!v.ok) assert.equal(v.code, 'zero_amount')
})

test('a market-priced token never takes the policy path', () => {
  const trend = getChain('base')!.tokens.find((t) => t.symbol === 'TREND')
  if (!trend) return // TREND is not registered in every environment; the assertion below is the point
  const d = decideCredit({
    chainSlug: 'base',
    token: trend.address,
    oracleMicros: 8_800_000,
  })
  assert.equal(d.status, 'pending_conversion')
  assert.equal(d.creditMicros, 0)
})
