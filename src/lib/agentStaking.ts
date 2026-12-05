/**
 * Agent access earned by staking THIRDEYE.
 *
 * There is no staking contract yet, so nothing here moves tokens. This is the RULES layer: given a
 * staked balance read from wherever it is eventually held, it decides what the holder is entitled
 * to. Keeping it pure means the tiers can be argued about and tested before any contract exists,
 * and the same function serves the API, the UI and the enforcement check.
 *
 * Two deliberate choices:
 *
 *  - Access is DENIED, never defaulted, when the balance cannot be read as a finite non-negative
 *    number. A corrupt or missing read must not grant entitlement, so the failure mode is a user
 *    seeing "no stake" rather than an unearned allowance.
 *  - Tier thresholds are inclusive: staking exactly the threshold earns that tier. A boundary that
 *    excluded its own number would make the published threshold a lie by one wei.
 *
 * THRESHOLDS ARE PROVISIONAL. They are stated in tokens because that is how a staker thinks, but
 * the dollar equivalent at the published policy rate of $0.00008 is shown in the comments so the
 * economics are visible: 10,000 THIRDEYE is $0.80 of stake. Sam has not approved these numbers, so
 * they must not be published as terms until he does.
 */

export type AgentAccessTier = {
  id: string
  label: string
  /** Inclusive lower bound, in whole THIRDEYE tokens. */
  minTokens: number
  maxAgents: number
  monthlyCalls: number
  mcp: boolean
}

/** Ascending by minTokens. The floor entry has minTokens 0 and grants nothing. */
export const AGENT_ACCESS_TIERS: readonly AgentAccessTier[] = [
  { id: 'none', label: 'No stake', minTokens: 0, maxAgents: 0, monthlyCalls: 0, mcp: false },
  // $0.80 of stake at the policy rate.
  { id: 'solo', label: 'Solo builder', minTokens: 10_000, maxAgents: 1, monthlyCalls: 5_000, mcp: false },
  // $8.
  { id: 'builder', label: 'Builder', minTokens: 100_000, maxAgents: 5, monthlyCalls: 50_000, mcp: true },
  // $80.
  { id: 'studio', label: 'Studio', minTokens: 1_000_000, maxAgents: 25, monthlyCalls: 500_000, mcp: true },
  // $800.
  { id: 'partner', label: 'Partner', minTokens: 10_000_000, maxAgents: 100, monthlyCalls: 5_000_000, mcp: true },
]

export type AgentAccess = {
  tier: string
  label: string
  stakedTokens: number
  maxAgents: number
  monthlyCalls: number
  mcp: boolean
  /** Null at the top tier, or when no stake is held. */
  nextTier: { id: string; label: string; minTokens: number; tokensToNextTier: number } | null
  /** Plain-language explanation, suitable for showing to the staker. */
  reason: string
}

const floorTier = AGENT_ACCESS_TIERS[0]

function noStake(reason: string): AgentAccess {
  return {
    tier: floorTier.id,
    label: floorTier.label,
    stakedTokens: 0,
    maxAgents: 0,
    monthlyCalls: 0,
    mcp: false,
    nextTier: null,
    reason,
  }
}

/**
 * Resolve what a staked balance entitles. Pure and total: every input returns an access decision,
 * and every unusable input returns the no-stake decision rather than throwing.
 */
export function agentAccessFor(stakedTokens: number): AgentAccess {
  const n = Number(stakedTokens)
  if (!Number.isFinite(n)) return noStake('Staked balance could not be read, so no access is granted.')
  if (n < 0) return noStake('A negative balance is not a stake, so no access is granted.')

  // Highest qualifying tier wins; tiers are ascending, so scan downward.
  const qualifying = [...AGENT_ACCESS_TIERS].reverse().find((t) => n >= t.minTokens) ?? floorTier
  const idx = AGENT_ACCESS_TIERS.findIndex((t) => t.id === qualifying.id)
  const next = AGENT_ACCESS_TIERS[idx + 1] ?? null

  if (qualifying.id === floorTier.id) {
    const first = AGENT_ACCESS_TIERS[1]
    return {
      ...noStake(
        `Staking ${first.minTokens.toLocaleString('en-US')} THIRDEYE unlocks ${first.label}.`
      ),
      nextTier: { id: first.id, label: first.label, minTokens: first.minTokens, tokensToNextTier: first.minTokens },
    }
  }

  return {
    tier: qualifying.id,
    label: qualifying.label,
    stakedTokens: n,
    maxAgents: qualifying.maxAgents,
    monthlyCalls: qualifying.monthlyCalls,
    mcp: qualifying.mcp,
    nextTier: next
      ? {
          id: next.id,
          label: next.label,
          minTokens: next.minTokens,
          tokensToNextTier: Math.max(0, next.minTokens - n),
        }
      : null,
    reason: `Staked ${n.toLocaleString('en-US')} THIRDEYE earns ${qualifying.label}.`,
  }
}

/**
 * Convert a raw onchain balance into whole tokens for the tier check.
 * Returns null rather than a number when the read is unusable, so the caller denies access.
 */
export function parseStakedAmount(raw: bigint | null | undefined, decimals: number): number | null {
  if (raw == null) return null
  const d = Number(decimals)
  if (!Number.isInteger(d) || d < 0 || d > 36) return null
  if (typeof raw !== 'bigint' || raw < 0n) return null
  const whole = Number(raw) / 10 ** d
  return Number.isFinite(whole) ? whole : null
}
