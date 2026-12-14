import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  AGENT_ACCESS_TIERS,
  agentAccessFor,
  parseStakedAmount,
} from '../src/lib/agentStaking.js'

const TIERS = AGENT_ACCESS_TIERS
const solo = TIERS.find((t) => t.id === 'solo')!
const builder = TIERS.find((t) => t.id === 'builder')!
const partner = TIERS.find((t) => t.id === 'partner')!

test('the tier table is ordered and the floor grants nothing', () => {
  assert.equal(TIERS[0].minTokens, 0)
  assert.equal(TIERS[0].maxAgents, 0)
  assert.equal(TIERS[0].monthlyCalls, 0)
  for (let i = 1; i < TIERS.length; i++) {
    assert.ok(TIERS[i].minTokens > TIERS[i - 1].minTokens, `${TIERS[i].id} must sit above ${TIERS[i - 1].id}`)
    assert.ok(TIERS[i].maxAgents > TIERS[i - 1].maxAgents, 'agents must increase with tier')
    assert.ok(TIERS[i].monthlyCalls > TIERS[i - 1].monthlyCalls, 'calls must increase with tier')
  }
})

test('no stake grants no access and names what would unlock it', () => {
  const a = agentAccessFor(0)
  assert.equal(a.tier, 'none')
  assert.equal(a.maxAgents, 0)
  assert.equal(a.monthlyCalls, 0)
  assert.equal(a.mcp, false)
  assert.equal(a.nextTier?.id, 'solo')
  assert.match(a.reason, /Solo builder/)
})

test('a threshold is inclusive: staking exactly the number earns the tier', () => {
  const a = agentAccessFor(solo.minTokens)
  assert.equal(a.tier, 'solo')
  assert.equal(a.maxAgents, solo.maxAgents)
})

test('one token below a threshold stays on the lower tier', () => {
  const a = agentAccessFor(builder.minTokens - 1)
  assert.equal(a.tier, 'solo')
  assert.equal(a.nextTier?.id, 'builder')
  assert.equal(a.nextTier?.tokensToNextTier, 1)
})

test('a balance between thresholds reports the distance to the next one', () => {
  const mid = builder.minTokens + 250_000
  const a = agentAccessFor(mid)
  assert.equal(a.tier, 'builder')
  assert.equal(a.nextTier?.id, 'studio')
  assert.equal(a.nextTier?.tokensToNextTier, TIERS.find((t) => t.id === 'studio')!.minTokens - mid)
})

test('the top tier has no next tier and does not claim one', () => {
  const a = agentAccessFor(partner.minTokens * 3)
  assert.equal(a.tier, 'partner')
  assert.equal(a.nextTier, null)
  assert.ok(a.maxAgents > 0)
})

test('an unusable balance denies access rather than granting it', () => {
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1]) {
    const a = agentAccessFor(bad)
    assert.equal(a.tier, 'none', `${bad} must not earn access`)
    assert.equal(a.maxAgents, 0)
    assert.equal(a.mcp, false)
  }
})

test('MCP is off on the entry tier and on from the second paid tier', () => {
  assert.equal(agentAccessFor(solo.minTokens).mcp, false)
  assert.equal(agentAccessFor(builder.minTokens).mcp, true)
})

test('raw balances convert at the token decimals', () => {
  assert.equal(parseStakedAmount(10_000n * 10n ** 18n, 18), 10_000)
  assert.equal(parseStakedAmount(0n, 18), 0)
  assert.equal(parseStakedAmount(1n, 6), 0.000001)
})

test('a raw balance that cannot be trusted returns null, not zero', () => {
  // Zero would be a legitimate answer meaning "no stake"; null means "we do not know", and the
  // caller must deny rather than treat an unreadable balance as an empty one.
  assert.equal(parseStakedAmount(null, 18), null)
  assert.equal(parseStakedAmount(undefined, 18), null)
  assert.equal(parseStakedAmount(-1n, 18), null)
  assert.equal(parseStakedAmount(1n, -1), null)
  assert.equal(parseStakedAmount(1n, 99), null)
  assert.equal(parseStakedAmount(1n, 1.5), null)
})

test('an unreadable balance and an empty one are distinguishable to the caller', () => {
  assert.equal(parseStakedAmount(null, 18), null)
  assert.equal(parseStakedAmount(0n, 18), 0)
  assert.notEqual(parseStakedAmount(null, 18), parseStakedAmount(0n, 18))
})
