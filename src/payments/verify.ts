import { createPublicClient, http, parseAbi } from 'viem'
import { env, platformReceivers } from '../lib/env.js'
import { getTokenPriceUsd } from './oracle.js'
import { getChain, CHAINS, ChainConfig } from './chains.js'

export type VerifyErrorCode =
  | 'not_found'
  | 'failed_tx'
  | 'unsupported_token'
  | 'wrong_recipient'
  | 'wrong_sender'
  | 'zero_amount'
  | 'price_unavailable'
  | 'liquidity_too_low'
  | 'deposit_too_large'

export type VerifyResult =
  | {
      ok: true
      token: string
      amount_usd_micros: number
      /** Raw token units received (string, bigint-safe). */
      raw_amount?: string
      /** Effective USD price used, when the token is oracle-priced. */
      price_usd?: number
      /** Credit haircut applied, in basis points. */
      haircut_bps?: number
      /** Credit premium applied, in basis points (platform token perk). */
      bonus_bps?: number
      /** Value of the tokens before the bonus, in USD. */
      base_usd?: number
    }
  | { ok: false; code: VerifyErrorCode; message: string }

const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef'

function parseTopicAddress(topic?: string): string {
  if (!topic) return ''
  const clean = String(topic).toLowerCase().replace(/^0x/, '')
  if (clean.length < 40) return ''
  return '0x' + clean.slice(-40)
}

function parseDataValue(data: any): bigint {
  if (typeof data === 'bigint') return data
  if (typeof data === 'number') return BigInt(data)
  if (typeof data === 'string') {
    const clean = data.trim()
    if (!clean || clean === '0x') return 0n
    return BigInt(clean)
  }
  return 0n
}

export function parseTransferLogs(
  receipt: any,
  chainConfig: ChainConfig,
  receiverAddress: string | string[],
  fromWallet: string
): VerifyResult {
  if (!receipt) {
    return { ok: false, code: 'not_found', message: 'Transaction receipt not found' }
  }

  const statusStr = String(receipt.status ?? '').toLowerCase()
  if (
    receipt.status === false ||
    statusStr === 'reverted' ||
    statusStr === '0' ||
    (statusStr !== 'success' && statusStr !== '1' && statusStr !== 'true')
  ) {
    return { ok: false, code: 'failed_tx', message: 'Transaction status is not success' }
  }

  const logs = receipt.logs
  if (!Array.isArray(logs) || logs.length === 0) {
    return { ok: false, code: 'not_found', message: 'No logs in transaction receipt' }
  }

  const transferLogs: Array<{
    address: string
    from: string
    to: string
    value: bigint
  }> = []

  for (const l of logs) {
    const topic0 = l.topics?.[0]
    if (topic0 && String(topic0).toLowerCase() === TRANSFER_TOPIC) {
      const from = parseTopicAddress(l.topics?.[1])
      const to = parseTopicAddress(l.topics?.[2])
      const address = String(l.address || '').toLowerCase()
      const value = parseDataValue(l.data)
      transferLogs.push({ address, from, to, value })
    }
  }

  if (transferLogs.length === 0) {
    return { ok: false, code: 'not_found', message: 'No ERC-20 Transfer log found in transaction' }
  }

  // A deposit is ours whichever of our receiving wallets it lands in, so the caller may pass
  // one address or the whole set. Empty entries are dropped rather than matched.
  const receivers = new Set(
    (Array.isArray(receiverAddress) ? receiverAddress : [receiverAddress])
      .map((a) => String(a || '').toLowerCase())
      .filter(Boolean)
  )
  const fromLower = (fromWallet || '').toLowerCase()

  // Look for exact match
  const validLog = transferLogs.find((l) => {
    const tokenConfig = chainConfig.tokens.find((t) => t.address.toLowerCase() === l.address)
    return tokenConfig && receivers.has(l.to) && l.from === fromLower && l.value > 0n
  })

  if (validLog) {
    const tokenConfig = chainConfig.tokens.find((t) => t.address.toLowerCase() === validLog.address)!
    const rawAmount = validLog.value
    if (tokenConfig.stable === false || tokenConfig.oracle) {
      // Non-stable tokens are valued later in verifyDeposit, which is async.
      return {
        ok: true,
        token: validLog.address,
        amount_usd_micros: 0,
        raw_amount: rawAmount.toString(),
      }
    }
    const amount_usd_micros = Number(
      (rawAmount * 1_000_000n) / (10n ** BigInt(tokenConfig.decimals))
    )
    return {
      ok: true,
      token: validLog.address,
      amount_usd_micros,
      raw_amount: rawAmount.toString(),
    }
  }

  // Reason for non-match
  const zeroLog = transferLogs.find((l) => {
    const tokenConfig = chainConfig.tokens.find((t) => t.address.toLowerCase() === l.address)
    return tokenConfig && receivers.has(l.to) && l.from === fromLower && l.value === 0n
  })
  if (zeroLog) {
    return { ok: false, code: 'zero_amount', message: 'Deposit transfer amount is zero' }
  }

  const wrongSenderLog = transferLogs.find((l) => {
    const tokenConfig = chainConfig.tokens.find((t) => t.address.toLowerCase() === l.address)
    return tokenConfig && receivers.has(l.to) && l.from !== fromLower
  })
  if (wrongSenderLog) {
    return { ok: false, code: 'wrong_sender', message: 'Sender address does not match registered wallet' }
  }

  const wrongRecipientLog = transferLogs.find((l) => {
    const tokenConfig = chainConfig.tokens.find((t) => t.address.toLowerCase() === l.address)
    return tokenConfig && !receivers.has(l.to)
  })
  if (wrongRecipientLog) {
    return { ok: false, code: 'wrong_recipient', message: 'Recipient address does not match platform receiver' }
  }

  const unsupportedTokenLog = transferLogs.find((l) => {
    const tokenConfig = chainConfig.tokens.find((t) => t.address.toLowerCase() === l.address)
    return !tokenConfig
  })
  if (unsupportedTokenLog) {
    return { ok: false, code: 'unsupported_token', message: 'Token is not supported on this chain' }
  }

  return { ok: false, code: 'not_found', message: 'No matching deposit transfer found in transaction' }
}


export type DepositValuation =
  | { ok: true; amount_usd_micros: number; base_usd: number; haircut_bps: number; bonus_bps: number }
  | { ok: false; code: 'deposit_too_large' | 'zero_amount'; message: string }

/**
 * Turn a token amount plus a quoted price into the credit a deposit earns.
 *
 * Pure, and deliberately separate from the receipt lookup, because this is the function that
 * decides how much money a deposit creates. The order matters and is the whole point:
 *
 *   1. apply the haircut to reach the valued amount,
 *   2. compare that valued amount against the per-deposit cap and REFUSE if it is over,
 *   3. only then add the bonus.
 *
 * The cap is therefore checked on value, never on value-plus-bonus, so the bonus cannot be used
 * to walk past the limit. A deposit over the cap is refused rather than clamped: clamping would
 * silently accept an amount the platform did not agree to, and leave the sender's excess tokens
 * with us and no credit against them.
 */
export function valueDeposit(input: {
  symbol: string
  oracle: { haircutBps: number; bonusBps?: number; maxDepositUsd: number }
  tokenAmount: number
  priceUsd: number
}): DepositValuation {
  const { symbol, oracle, tokenAmount, priceUsd } = input
  const haircutBps = Number(oracle.haircutBps ?? 0)
  const bonusBps = Number(oracle.bonusBps ?? 0)
  const haircut = 1 - haircutBps / 10_000
  const netUsd = tokenAmount * priceUsd * haircut

  if (!Number.isFinite(netUsd)) {
    return { ok: false, code: 'zero_amount', message: 'Deposit value could not be computed.' }
  }
  // Compare in whole micro-dollars, the same unit the credit is issued in. Two inexact floats
  // multiplied together can land a hair above the cap for a deposit that is exactly at it
  // (312,500 THIRDEYE at $0.00008 evaluates to 25.000000000000004), and refusing a deposit that
  // is precisely at the published limit is a bug the sender cannot see or fix.
  const netMicros = Math.round(netUsd * 1_000_000)
  const capMicros = Math.round(oracle.maxDepositUsd * 1_000_000)
  if (netMicros > capMicros) {
    return {
      ok: false,
      code: 'deposit_too_large',
      message: `Deposit is worth about $${netUsd.toFixed(
        2
      )}, above the $${oracle.maxDepositUsd} cap for ${symbol}. Send a smaller amount.`,
    }
  }
  if (netUsd < 0.01) {
    return { ok: false, code: 'zero_amount', message: 'Deposit value is below $0.01 after conversion.' }
  }

  const creditedUsd = netUsd * (1 + bonusBps / 10_000)
  return {
    ok: true,
    amount_usd_micros: Math.floor(creditedUsd * 1_000_000),
    base_usd: netUsd,
    haircut_bps: haircutBps,
    bonus_bps: bonusBps,
  }
}

export async function verifyDeposit({
  chain,
  txHash,
  fromWallet,
}: {
  chain: string
  txHash: string
  fromWallet: string
}): Promise<VerifyResult> {
  const chainConfig = getChain(chain)
  if (!chainConfig) {
    return { ok: false, code: 'not_found', message: `Chain '${chain}' not found` }
  }

  const hash = (txHash.startsWith('0x') ? txHash : `0x${txHash}`).toLowerCase() as `0x${string}`

  try {
    const client = createPublicClient({
      transport: http(chainConfig.rpc),
    })
    const receipt = await client.getTransactionReceipt({ hash })
    if (!receipt) {
      return { ok: false, code: 'not_found', message: 'Transaction receipt not found' }
    }

    const parsed = parseTransferLogs(receipt, chainConfig, platformReceivers(), fromWallet)
    if (!parsed.ok) return parsed

    const tokenConfig = chainConfig.tokens.find(
      (t) => t.address.toLowerCase() === parsed.token.toLowerCase()
    )
    if (!tokenConfig?.oracle || !parsed.raw_amount) return parsed

    // Oracle-priced deposit token: quote, guard, then credit with a haircut.
    const quote = await getTokenPriceUsd(tokenConfig)
    if (!quote) {
      return {
        ok: false,
        code: 'price_unavailable',
        message: `No live price for ${tokenConfig.symbol}. This deposit cannot be valued right now.`,
      }
    }
    const floor = Number(tokenConfig.oracle.minLiquidityUsd ?? 0)
    if (!quote.policy && quote.liquidityUsd < floor) {
      return {
        ok: false,
        code: 'liquidity_too_low',
        message: `${tokenConfig.symbol} market liquidity ($${Math.round(
          quote.liquidityUsd
        )}) is below the $${floor} floor.`,
      }
    }

    const rawAmount = BigInt(parsed.raw_amount)
    const tokenAmount = Number(rawAmount) / 10 ** tokenConfig.decimals

    const valued = valueDeposit({
      symbol: tokenConfig.symbol,
      oracle: tokenConfig.oracle,
      tokenAmount,
      priceUsd: quote.priceUsd,
    })
    if (!valued.ok) return { ok: false, code: valued.code, message: valued.message }

    return {
      ok: true,
      token: parsed.token,
      amount_usd_micros: valued.amount_usd_micros,
      raw_amount: parsed.raw_amount,
      price_usd: quote.priceUsd,
      haircut_bps: valued.haircut_bps,
      bonus_bps: valued.bonus_bps,
      base_usd: valued.base_usd,
    }
  } catch (err: any) {
    return {
      ok: false,
      code: 'not_found',
      message: err?.message || 'Transaction receipt not found',
    }
  }
}

/**
 * Find any ERC-20 transfer into one of our receiving wallets, whatever the
 * token is. Registration is not required: an unregistered token is valued by
 * the market analysis before it can be credited, so we do not need a hardcoded
 * list to accept a payment.
 */
export type IncomingTransfer = {
  chain_id: number
  tx_hash: string
  token: string
  from: string
  to: string
  raw_amount: string
  decimals: number
  registered: boolean
  block_number: number
}

export async function findIncomingTransfer(params: {
  chainId: number
  txHash: string
  receivers: string[]
}): Promise<{ ok: true; transfer: IncomingTransfer } | { ok: false; code: string; message: string }> {
  const chainConfig = getChain(String(params.chainId)) ?? CHAINS.find((c) => c.chainId === params.chainId)
  if (!chainConfig) {
    return { ok: false, code: 'unsupported_chain', message: `Chain ${params.chainId} is not configured` }
  }
  if (!/^0x[0-9a-fA-F]{64}$/.test(params.txHash)) {
    return { ok: false, code: 'not_found', message: 'tx_hash must be a 32-byte hex hash' }
  }
  const receivers = params.receivers.map((r) => String(r || '').toLowerCase()).filter((r) => /^0x[0-9a-f]{40}$/.test(r))
  if (receivers.length === 0) {
    return { ok: false, code: 'wrong_recipient', message: 'No platform receiving wallet is configured' }
  }

  const client = createPublicClient({ transport: http(chainConfig.rpc) })
  let receipt: any
  try {
    receipt = await client.request({ method: 'eth_getTransactionReceipt', params: [params.txHash as `0x${string}`] } as any)
  } catch (err: any) {
    return { ok: false, code: 'not_found', message: `Could not read receipt: ${err?.shortMessage || err?.message || 'rpc error'}` }
  }
  if (!receipt) return { ok: false, code: 'not_found', message: 'Transaction not found on this chain' }
  if (!(receipt.status === '0x1' || receipt.status === 1 || receipt.status === true)) {
    return { ok: false, code: 'failed_tx', message: 'Transaction did not succeed' }
  }

  // Native sends are recorded against the zero address, the same sentinel Uniswap v4 and the
  // market analyser use for the native coin.
  const NATIVE_SENTINEL = '0x0000000000000000000000000000000000000000'
  const candidates: Array<{ token: string; from: string; to: string; value: bigint }> = []
  for (const l of receipt.logs || []) {
    if (String(l.topics?.[0] || '').toLowerCase() !== TRANSFER_TOPIC) continue
    if ((l.topics || []).length < 3) continue // ERC-721 style; not a fungible deposit
    const to = parseTopicAddress(l.topics[2])
    if (!receivers.includes(to)) continue
    const value = parseDataValue(l.data)
    if (value <= 0n) continue
    candidates.push({ token: String(l.address || '').toLowerCase(), from: parseTopicAddress(l.topics[1]), to, value })
  }
  // A native send (ETH, BNB) emits no Transfer log, so it has to be read from the transaction
  // itself. Without this a native deposit looked like "wrong recipient" and could never be claimed.
  if (candidates.length === 0) {
    try {
      const tx: any = await client.request({ method: 'eth_getTransactionByHash', params: [params.txHash as `0x${string}`] } as any)
      const to = String(tx?.to || '').toLowerCase()
      const value = tx?.value ? BigInt(tx.value) : 0n
      if (tx && to && receivers.includes(to) && value > 0n) {
        candidates.push({ token: NATIVE_SENTINEL, from: String(tx.from || '').toLowerCase(), to, value })
      }
    } catch {
      // Fall through to the refusal below; an unreadable tx is not a deposit.
    }
  }
  if (candidates.length === 0) {
    return {
      ok: false,
      code: 'wrong_recipient',
      message: `No ERC-20 or native transfer to a platform wallet in this transaction (looked for ${receivers.length} receiver${receivers.length === 1 ? '' : 's'})`,
    }
  }

  // Largest transfer wins: dust transfers are a common distraction in a tx.
  candidates.sort((a, b) => (b.value > a.value ? 1 : b.value < a.value ? -1 : 0))
  const pick = candidates[0]
  const registeredToken = chainConfig.tokens.find((t) => t.address.toLowerCase() === pick.token)

  // ETH and BNB are both 18 decimals and have no contract to ask.
  let decimals = registeredToken?.decimals ?? (pick.token === NATIVE_SENTINEL ? 18 : undefined)
  if (decimals === undefined) {
    try {
      const dec = await client.readContract({
        address: pick.token as `0x${string}`,
        abi: parseAbi(['function decimals() view returns (uint8)']),
        functionName: 'decimals',
      })
      decimals = Number(dec)
    } catch {
      return { ok: false, code: 'unsupported_token', message: 'Token does not implement decimals(); refusing to guess its scale' }
    }
  }
  if (!Number.isFinite(decimals) || decimals > 36) {
    return { ok: false, code: 'unsupported_token', message: `Implausible token decimals (${decimals})` }
  }

  return {
    ok: true,
    transfer: {
      chain_id: params.chainId,
      tx_hash: params.txHash.toLowerCase(),
      token: pick.token,
      from: pick.from,
      to: pick.to,
      raw_amount: pick.value.toString(),
      decimals,
      registered: Boolean(registeredToken),
      block_number: Number(receipt.blockNumber ?? 0),
    },
  }
}

/**
 * Does the wallet that actually sent the transfer belong to the authenticated caller?
 *
 * /api/credits/deposit has always passed the session wallet into verifyDeposit, but the newer
 * /api/credits/payment-review values the transfer, records a payment row and can release
 * spendable credit without ever comparing the sender to the caller. Because recording is
 * first-claim-wins, an observer of any inbound transfer to our receivers could claim it as
 * their own before the real sender did. This is a pure function so the rule can be tested
 * without a chain or a database.
 */
export type SenderOwnershipVerdict =
  | { ok: true; sender: string }
  | { ok: false; code: 'sender_not_owner' | 'sender_missing'; message: string }

export function checkSenderOwnership(input: { sender?: string | null; sessionWallet?: string | null }): SenderOwnershipVerdict {
  const sender = String(input.sender ?? '').trim().toLowerCase()
  const wallet = String(input.sessionWallet ?? '').trim().toLowerCase()
  if (!/^0x[0-9a-f]{40}$/.test(sender)) {
    return { ok: false, code: 'sender_missing', message: 'The transfer has no readable sender address, so ownership cannot be established.' }
  }
  if (!/^0x[0-9a-f]{40}$/.test(wallet)) {
    return { ok: false, code: 'sender_not_owner', message: 'This account has no registered wallet, so a transfer cannot be attributed to it.' }
  }
  if (sender !== wallet) {
    return {
      ok: false,
      code: 'sender_not_owner',
      message: 'The sender of this transfer is not the wallet signed in to this account, so it cannot be claimed here.',
    }
  }
  return { ok: true, sender }
}
