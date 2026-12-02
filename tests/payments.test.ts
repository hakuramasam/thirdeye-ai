process.env.PGLITE_DIR = 'memory://'
process.env.PLATFORM_RECEIVER_ADDRESS = '0x1111111111111111111111111111111111111111'

import { describe, it, before } from 'node:test'
import assert from 'node:assert/strict'
import { Hono } from 'hono'

const { migrate, query } = await import('../src/db/index.js')
const { env } = await import('../src/lib/env.js')
const { createSessionToken } = await import('../src/lib/session.js')
const { debitForUsage, creditDeposit, getBalanceMicros } = await import('../src/lib/billing.js')
const { CHAINS, getChain } = await import('../src/payments/chains.js')
const { parseTransferLogs, findIncomingTransfer, valueIncomingTransfer } = await import('../src/payments/verify.js')
const { registerCreditsRoutes } = await import('../src/routes/credits.js')
const { registerStatsRoutes } = await import('../src/routes/stats.js')
import type { AppEnv } from '../src/lib/types.js'

function addressToTopic(addr: string): string {
  const clean = addr.toLowerCase().replace(/^0x/, '')
  return '0x' + clean.padStart(64, '0')
}

function uint256ToHex(val: bigint): string {
  return '0x' + val.toString(16).padStart(64, '0')
}

async function withJsonRpcStub(responses: Record<string, any[]>, run: () => Promise<void>) {
  const original = globalThis.fetch
  globalThis.fetch = (async (_input: any, init: any) => {
    const request = JSON.parse(String(init?.body ?? '{}'))
    const queue = responses[request.method] ?? []
    const result = queue.length ? queue.shift() : null
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }) as any
  try { await run() } finally { globalThis.fetch = original }
}

function makeFixtureReceipt({
  status = 'success',
  tokenAddress = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
  fromAddress = '0x2222222222222222222222222222222222222222',
  toAddress = '0x1111111111111111111111111111111111111111',
  value = 10000000n, // $10 USD (6 decimals)
}: {
  status?: string
  tokenAddress?: string
  fromAddress?: string
  toAddress?: string
  value?: bigint
} = {}) {
  return {
    status,
    logs: [
      {
        address: tokenAddress,
        topics: [
          '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef',
          addressToTopic(fromAddress),
          addressToTopic(toAddress),
        ],
        data: uint256ToHex(value),
      },
    ],
  }
}

describe('Payments & Credits Module B Tests', () => {
  it('values the exact transfer selected by the receipt scanner', async () => {
    const selected = await valueIncomingTransfer({
      chain_id: 56,
      tx_hash: '0x' + '1'.repeat(64),
      token: '0x55d398326f99059ff775485246999027b3197955',
      from: '0x' + '2'.repeat(40),
      to: '0x' + '3'.repeat(40),
      raw_amount: '1000000000000000000',
      decimals: 18,
      registered: true,
      block_number: 10,
      confirmations: 12,
      required_confirmations: 10,
    })
    assert.equal(selected.ok, true)
    if (selected.ok) {
      assert.equal(selected.token.toLowerCase(), '0x55d398326f99059ff775485246999027b3197955')
      assert.equal(selected.amount_usd_micros, 1_000_000)
    }

    const subCent = await valueIncomingTransfer({
      chain_id: 8453, tx_hash: '0x' + '2'.repeat(64),
      token: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
      from: '0x' + '2'.repeat(40), to: '0x' + '3'.repeat(40),
      raw_amount: '9999', decimals: 6, registered: true, block_number: 10,
      confirmations: 12, required_confirmations: 10,
    })
    assert.equal(subCent.ok, true, 'sub-cent transfers are retained for audit')
    if (subCent.ok) assert.equal(subCent.amount_usd_micros, 0, 'USDC below $0.01 is valued at zero and refused by credit policy')

    const native = await valueIncomingTransfer({
      chain_id: 8453, tx_hash: '0x' + '3'.repeat(64),
      token: '0x0000000000000000000000000000000000000000',
      from: '0x' + '2'.repeat(40), to: '0x' + '3'.repeat(40),
      raw_amount: '10000000000000000', decimals: 18, registered: true, block_number: 10,
      confirmations: 12, required_confirmations: 10,
    }, async (_token: any) => ({ priceUsd: 2000, liquidityUsd: 100000, policy: false } as any))
    assert.equal(native.ok, true, 'native ETH uses the configured WETH market price')
    if (native.ok) {
      assert.equal(native.token, '0x0000000000000000000000000000000000000000')
      assert.equal(native.amount_usd_micros, 18_000_000, 'the native-token haircut is applied')
    }
  })

  it('a single null receipt stays retryable, while a canonical block mismatch confirms a reorg', async () => {
    const hash = '0x' + '9'.repeat(64)
    await withJsonRpcStub({
      eth_getTransactionReceipt: [null],
      eth_getTransactionByHash: [null],
    }, async () => {
      const missing = await findIncomingTransfer({ chainId: 8453, txHash: hash, receivers: ['0x' + '1'.repeat(40)] })
      assert.equal(missing.ok, false)
      if (!missing.ok) assert.equal(missing.code, 'receipt_unavailable')
    })
    await withJsonRpcStub({
      eth_getTransactionReceipt: [null],
      eth_getTransactionByHash: [{ blockNumber: '0x64', blockHash: '0x' + 'a'.repeat(64) }],
      eth_getBlockByNumber: [{ hash: '0x' + 'b'.repeat(64) }],
    }, async () => {
      const reorg = await findIncomingTransfer({ chainId: 8453, txHash: hash, receivers: ['0x' + '1'.repeat(40)] })
      assert.equal(reorg.ok, false)
      if (!reorg.ok) assert.equal(reorg.code, 'reorg_confirmed')
    })
  })
  const testUser = {
    id: 'usr_test_b',
    wallet: '0x2222222222222222222222222222222222222222',
    role: 'user',
    created_at: '',
  }

  before(async () => {
    await migrate()
    await query('INSERT INTO users (id, wallet, role) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [
      testUser.id,
      testUser.wallet,
      testUser.role,
    ])
  })

  it('(a) billing lifecycle from foundation', async () => {
    const userId = 'usr_billing_life'
    await query('INSERT INTO users (id, wallet, role) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [
      userId,
      '0x3333333333333333333333333333333333333333',
      'user',
    ])

    // Insufficient debit
    const debit1 = await debitForUsage(userId, 500, 'ref_fail')
    assert.equal(debit1.ok, false)
    assert.equal(debit1.balance, 0)

    // Deposit funds
    const dep = await creditDeposit(userId, 1000000, {
      chain: 'base',
      txHash: '0xlife1',
      token: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
    })
    assert.equal(dep.credited, true)
    assert.equal(dep.balance, 1000000)

    // Sufficient debit
    const debit2 = await debitForUsage(userId, 400000, 'ref_pass')
    assert.equal(debit2.ok, true)
    assert.equal(debit2.balance, 600000)

    const finalBal = await getBalanceMicros(userId)
    assert.equal(finalBal, 600000)
  })

  it('(b) creditDeposit idempotency', async () => {
    const userId = 'usr_idempotent'
    await query('INSERT INTO users (id, wallet, role) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [
      userId,
      '0x4444444444444444444444444444444444444444',
      'user',
    ])

    const ref = {
      chain: 'base',
      txHash: '0xidem_tx_hash',
      token: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
    }

    const first = await creditDeposit(userId, 5000000, ref)
    assert.equal(first.credited, true)
    assert.equal(first.balance, 5000000)

    const second = await creditDeposit(userId, 5000000, ref)
    assert.equal(second.credited, false)
    assert.equal(second.balance, 5000000)

    const depRows = await query('SELECT * FROM deposits WHERE chain = $1 AND tx_hash = $2', [
      ref.chain,
      ref.txHash,
    ])
    assert.equal(depRows.rowCount, 1)
  })

  it('(c) parseTransferLogs fixture tests', async () => {
    const baseChain = getChain('base')!
    const receiver = '0x1111111111111111111111111111111111111111'
    const sender = '0x2222222222222222222222222222222222222222'

    // 1. Correct transfer
    const res1 = parseTransferLogs(makeFixtureReceipt(), baseChain, receiver, sender)
    assert.equal(res1.ok, true)
    if (res1.ok) {
      assert.equal(res1.token, '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913')
      assert.equal(res1.amount_usd_micros, 10000000)
    }

    // 2. Wrong sender
    const res2 = parseTransferLogs(
      makeFixtureReceipt({ fromAddress: '0x9999999999999999999999999999999999999999' }),
      baseChain,
      receiver,
      sender
    )
    assert.equal(res2.ok, false)
    if (!res2.ok) assert.equal(res2.code, 'wrong_sender')

    // 3. Wrong recipient
    const res3 = parseTransferLogs(
      makeFixtureReceipt({ toAddress: '0x9999999999999999999999999999999999999999' }),
      baseChain,
      receiver,
      sender
    )
    assert.equal(res3.ok, false)
    if (!res3.ok) assert.equal(res3.code, 'wrong_recipient')

    // 4. Unsupported token
    const res4 = parseTransferLogs(
      makeFixtureReceipt({ tokenAddress: '0x9999999999999999999999999999999999999999' }),
      baseChain,
      receiver,
      sender
    )
    assert.equal(res4.ok, false)
    if (!res4.ok) assert.equal(res4.code, 'unsupported_token')

    // 5. Failed tx
    const res5 = parseTransferLogs(
      makeFixtureReceipt({ status: 'reverted' }),
      baseChain,
      receiver,
      sender
    )
    assert.equal(res5.ok, false)
    if (!res5.ok) assert.equal(res5.code, 'failed_tx')

    // 6. Zero amount
    const res6 = parseTransferLogs(makeFixtureReceipt({ value: 0n }), baseChain, receiver, sender)
    assert.equal(res6.ok, false)
    if (!res6.ok) assert.equal(res6.code, 'zero_amount')
  })

  it('(d) route integration tests', async () => {
    const app = new Hono<AppEnv>()
    registerCreditsRoutes(app)
    registerStatsRoutes(app)

    const sessionToken = await createSessionToken(testUser)

    // GET /api/credits
    const credRes = await app.request('/api/credits', {
      headers: { 'x-session-token': sessionToken },
    })
    assert.equal(credRes.status, 200)
    const credJson = await credRes.json()
    assert.equal(typeof credJson.balance_usd_micros, 'number')
    assert.ok(Array.isArray(credJson.ledger))

    // GET /api/credits/deposit-info
    const infoRes = await app.request('/api/credits/deposit-info', {
      headers: { 'x-session-token': sessionToken },
    })
    assert.equal(infoRes.status, 200)
    const infoJson = await infoRes.json()
    assert.equal(infoJson.configured, true)
    assert.equal(infoJson.receiver_address, '0x1111111111111111111111111111111111111111')
    assert.ok(Array.isArray(infoJson.chains))

    // POST /api/credits/deposit with bad chain
    const badChainRes = await app.request('/api/credits/deposit', {
      method: 'POST',
      headers: {
        'x-session-token': sessionToken,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ chain: 'non_existent_chain', tx_hash: '0x123' }),
    })
    assert.equal(badChainRes.status, 404)
    const badChainJson = await badChainRes.json()
    assert.equal(badChainJson.error.code, 'not_found')

    // Stub the chain RPC: this test is about a null receipt, not public-node availability.
    const fakeZeroTxHash = '0x' + '0'.repeat(64)
    let fakeZeroJson: any
    await withJsonRpcStub({
      eth_getTransactionReceipt: [null],
      eth_getTransactionByHash: [null],
    }, async () => {
      const fakeZeroRes = await app.request('/api/credits/deposit', {
        method: 'POST',
        headers: {
          'x-session-token': sessionToken,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ chain: 'base', tx_hash: fakeZeroTxHash }),
      })
      assert.equal(fakeZeroRes.status, 422)
      fakeZeroJson = await fakeZeroRes.json()
    })
    assert.equal(fakeZeroJson.error.code, 'receipt_unavailable')

    // Unconfigured receiver address behavior
    const origReceiver = env.platformReceiverAddress
    env.platformReceiverAddress = ''

    const unconfInfoRes = await app.request('/api/credits/deposit-info', {
      headers: { 'x-session-token': sessionToken },
    })
    const unconfInfoJson = await unconfInfoRes.json()
    assert.equal(unconfInfoJson.configured, false)

    const unconfDepRes = await app.request('/api/credits/deposit', {
      method: 'POST',
      headers: {
        'x-session-token': sessionToken,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ chain: 'base', tx_hash: fakeZeroTxHash }),
    })
    assert.equal(unconfDepRes.status, 503)
    const unconfDepJson = await unconfDepRes.json()
    assert.equal(unconfDepJson.error.message, 'Platform receiver wallet not configured')

    env.platformReceiverAddress = origReceiver

    // GET /api/stats/me
    const statsMeRes = await app.request('/api/stats/me', {
      headers: { 'x-session-token': sessionToken },
    })
    assert.equal(statsMeRes.status, 200)
    const statsMeJson = await statsMeRes.json()
    assert.equal(statsMeJson.length, 14)

    // GET /api/stats/public
    const statsPubRes = await app.request('/api/stats/public')
    assert.equal(statsPubRes.status, 200)
    const statsPubJson = await statsPubRes.json()
    assert.ok(statsPubJson.totals)
    assert.equal(statsPubJson.series.length, 30)
  })
})
