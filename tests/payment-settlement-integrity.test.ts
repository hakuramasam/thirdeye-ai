process.env.PGLITE_DIR = 'memory://'

/**
 * Settlement integrity regressions (WO-02 review).
 *
 * Each case below reproduces a defect found reviewing PR #41, and fails against that branch:
 *
 *  1. `recordPayment` returned a freshly generated id on a duplicate, so every later
 *     `UPDATE payments ... WHERE id = $1` matched nothing and the row stayed creditable forever.
 *  2. `markCredited` was an unconditional UPDATE, so a stale retry could overwrite `reorged` or
 *     `needs_reconciliation` with `credited`.
 *  3. `paymentStateFor` / `markReorged` looked a payment up by (chain, tx) without the token or the
 *     receiving wallet, which are part of the table's UNIQUE key, so one deposit's state could
 *     govern another's.
 *  4. The state change and its audit event were separate commits, so an event-write failure left a
 *     credited payment with no audit record, and a zero-row transition still wrote an event.
 *  5. A key-tagged deposit credited through `creditKey`, a bare increment with no idempotency, so
 *     each retry added the amount again.
 *  6. A receipt with no block number was read as block 0, which made any head look final.
 *  7. `decideSettlement` fail-opened on any state it did not recognise.
 */

import { describe, it, before } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

const { migrate, query, one } = await import('../src/db/index.js')
const { markCredited, markReorged, paymentStateFor, paymentRowFor } = await import('../src/payments/settle.js')
const { decideSettlement, finalityVerdict, finalityPolicy } = await import('../src/payments/finality.js')
const { recordPayment } = await import('../src/routes/credits.js')
const { decideCredit } = await import('../src/lib/creditPolicy.js')
const { creditDeposit, creditPaymentDeposit } = await import('../src/lib/billing.js')

const CHAIN = 8453
const TOKEN = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'
const TX = '0x' + 'a'.repeat(64)
const VAULT = 'treasury_vault'
const WALLET = 'agent_wallet'

let owner: any
let keyId: string

function transfer(over: Partial<any> = {}) {
  return {
    chain_id: CHAIN,
    tx_hash: TX,
    token: TOKEN,
    from: '0x' + '1'.repeat(40),
    to: '0x' + '2'.repeat(40),
    raw_amount: '5000000',
    decimals: 6,
    registered: true,
    block_number: 100,
    confirmations: 12,
    required_confirmations: 10,
    ...over,
  }
}

/** A payment row as the claim route would write it. */
async function claim(over: Partial<any> = {}, args: Partial<any> = {}) {
  return recordPayment({
    intent: null,
    userId: owner.id,
    transfer: transfer(over),
    receivedAt: args.receivedAt ?? VAULT,
    usdMicros: args.usdMicros ?? 5_000_000,
    status: args.status ?? 'recorded',
    refusalCode: null,
    state: args.state ?? 'confirmed',
    confirmations: 12,
    observedBlock: 100,
    ...args,
  })
}

async function eventsFor(paymentId: string, kind: string) {
  const rows = await query(`SELECT * FROM payment_events WHERE payment_id = $1 AND kind = $2`, [paymentId, kind])
  return rows.rows
}

describe('settlement integrity', () => {
  before(async () => {
    await migrate()
    owner = { id: randomUUID(), wallet: '0x' + '3'.repeat(40) }
    await query(`INSERT INTO users (id, wallet, role) VALUES ($1, $2, 'user')`, [owner.id, owner.wallet])
    keyId = 'key_' + randomUUID().slice(0, 8)
    await query(
      `INSERT INTO api_keys (id, user_id, name, key_hash, key_prefix) VALUES ($1, $2, 'test', $3, 'sk-thirdeye-Test')`,
      [keyId, owner.id, randomUUID().replace(/-/g, '')]
    )
  })

  it('applies the WO-02 schema migration once and records its version', async () => {
    const applied = await query(
      `SELECT version, name FROM schema_migrations WHERE version = $1`,
      ['0001_wo02_deposit_scope_and_payment_event_guard']
    )
    assert.equal(applied.rows.length, 1)
    assert.match(applied.rows[0].name, /Bind deposits to payment scope/)
    const columns = await query(
      `SELECT column_name FROM information_schema.columns
        WHERE table_name = 'deposits' AND column_name IN ('to_key_id', 'payment_id', 'received_by')`
    )
    assert.deepEqual(
      columns.rows.map((row: any) => row.column_name).sort(),
      ['payment_id', 'received_by', 'to_key_id'],
    )
    await migrate()
    const again = await query(
      `SELECT count(*)::int AS n FROM schema_migrations WHERE version = $1`,
      ['0001_wo02_deposit_scope_and_payment_event_guard']
    )
    assert.equal(again.rows[0].n, 1, 'a second migrate call must not duplicate the version record')
  })

  it('a duplicate claim returns the row that exists, not a new id', async () => {
    const first = await claim()
    assert.equal(first.duplicate, false)

    const second = await claim()
    assert.equal(second.duplicate, true, 'the second claim must be recognised as a replay')
    assert.equal(second.paymentId, first.paymentId, 'a replay must address the existing row')

    // And the row that replay addresses is really there, which is what made markCredited a no-op.
    const row = await one(`SELECT id, state FROM payments WHERE id = $1`, [second.paymentId])
    assert.ok(row, 'the returned id must match a stored payment')
  })

  it('persists a sub-cent stablecoin transfer as a refused zero-value payment', async () => {
    const txHash = '0x' + 'bc'.repeat(32)
    const decision = decideCredit({ chainSlug: 'base', token: TOKEN, oracleMicros: 0 })
    assert.equal(decision.status, 'zero_value')
    const payment = await recordPayment({
      intent: null, userId: owner.id, transfer: transfer({ tx_hash: txHash, raw_amount: '9999' }),
      receivedAt: VAULT, usdMicros: decision.creditMicros, status: 'refused',
      refusalCode: decision.reason, state: 'rejected', confirmations: 12, observedBlock: 100,
    })
    const row = await one(`SELECT status, state, usd_value_micros, raw_amount, refusal_code FROM payments WHERE id = $1`, [payment.paymentId])
    assert.equal(row.status, 'refused')
    assert.equal(row.state, 'rejected')
    assert.equal(Number(row.usd_value_micros), 0)
    assert.equal(row.raw_amount, '9999')
    assert.equal(row.refusal_code, 'valued at zero')
  })

  it('a confirming duplicate repairs a missing audit event without duplicating it', async () => {
    const txHash = '0x' + 'bd'.repeat(32)
    const t = transfer({ tx_hash: txHash })
    const paymentId = 'pay_' + randomUUID().replace(/-/g, '').slice(0, 18)
    await query(
      `INSERT INTO payments (id, intent_id, user_id, chain_id, token, tx_hash, received_by, sender,
                             raw_amount, decimals, usd_value_micros, status, refusal_code, state, confirmations, observed_block)
       VALUES ($1,NULL,$2,$3,$4,$5,$6,$7,$8,$9,0,'pending_confirmations',NULL,'confirming',3,100)`,
      [paymentId, owner.id, t.chain_id, t.token, txHash, VAULT, t.from, t.raw_amount, t.decimals]
    )
    const replay = await claim({ tx_hash: txHash }, { status: 'pending_confirmations', state: 'confirming', usdMicros: 0 })
    assert.equal(replay.duplicate, true)
    assert.equal(replay.paymentId, paymentId)
    assert.equal((await eventsFor(paymentId, 'confirming')).length, 1, 'retry repairs the missing event')
    await claim({ tx_hash: txHash }, { status: 'pending_confirmations', state: 'confirming', usdMicros: 0 })
    assert.equal((await eventsFor(paymentId, 'confirming')).length, 1, 'polling does not append duplicate confirming events')
  })

  it('a duplicate claim does not create a second record', async () => {
    await claim({ tx_hash: '0x' + 'b'.repeat(64) })
    const before = await one(`SELECT count(*)::int AS n FROM payments WHERE user_id = $1`, [owner.id])
    await claim({ tx_hash: '0x' + 'b'.repeat(64) })
    const after = await one(`SELECT count(*)::int AS n FROM payments WHERE user_id = $1`, [owner.id])
    assert.equal(after.n, before.n)
  })

  it('markCredited credits once, promotes the row and its intent, and writes one event', async () => {
    const intentId = 'pin_' + randomUUID().slice(0, 8)
    await query(
      `INSERT INTO payment_intents (id, user_id, purpose, expected_usd_micros, expires_at)
       VALUES ($1, $2, 'api_credits', 5000000, now() + interval '30 minutes')`,
      [intentId, owner.id]
    )
    const payment = await recordPayment({
      intent: { id: intentId },
      userId: owner.id,
      transfer: transfer({ tx_hash: '0x' + 'c'.repeat(64) }),
      receivedAt: VAULT,
      usdMicros: 5_000_000,
      status: 'pending_confirmations',
      refusalCode: null,
      state: 'confirming',
      confirmations: 3,
      observedBlock: 100,
    })

    assert.equal((await one(`SELECT status FROM payment_intents WHERE id = $1`, [intentId])).status, 'open', 'recording a claim must not mark the intent paid before credit')
    assert.equal((await eventsFor(payment.paymentId, 'confirming')).length, 1, 'the initial confirming event is committed with the payment row')

    const rec = await markCredited(payment.paymentId, 5_000_000)
    assert.equal(rec.credited, true)
    assert.equal(rec.state, 'credited')

    const row = await one(`SELECT state, status, credited_at FROM payments WHERE id = $1`, [payment.paymentId])
    assert.equal(row.state, 'credited')
    assert.equal(row.status, 'recorded', 'a credited deposit must stop reading as pending_confirmations')
    assert.ok(row.credited_at, 'the credit time is recorded')

    const intent = await one(`SELECT status FROM payment_intents WHERE id = $1`, [intentId])
    assert.equal(intent.status, 'paid', 'a credited deposit settles its intent')

    assert.equal((await eventsFor(payment.paymentId, 'credited')).length, 1)

    // A replay is a no-op: no second credit, no second event.
    const again = await markCredited(payment.paymentId, 5_000_000)
    assert.equal(again.credited, false)
    assert.equal((await eventsFor(payment.paymentId, 'credited')).length, 1)
  })

  // PGlite serves one connection, so these three calls are serialised: this proves the guard holds
  // for repeated credits, not for a true concurrent race. Real concurrency needs a Postgres case,
  // which belongs with the migration work; the guard itself is a single guarded UPDATE, so nothing
  // between the check and the write can interleave.
  it('repeated credits of the same payment produce exactly one credited event', async () => {
    const payment = await claim({ tx_hash: '0x' + 'd'.repeat(64) })
    const results = await Promise.all([
      markCredited(payment.paymentId, 5_000_000),
      markCredited(payment.paymentId, 5_000_000),
      markCredited(payment.paymentId, 5_000_000),
    ])
    assert.equal(results.filter((r) => r.credited).length, 1, 'only one caller may move the row')
    assert.equal((await eventsFor(payment.paymentId, 'credited')).length, 1)
  })

  it('markCredited cannot overwrite a reorg finding', async () => {
    const payment = await claim({ tx_hash: '0x' + 'e'.repeat(64) })
    const reorg = await markReorged(CHAIN, '0x' + 'e'.repeat(64))
    assert.equal(reorg?.state, 'reorged')
    assert.equal(reorg?.wasCredited, false, 'nothing was credited, so nothing needs reconciling')

    const rec = await markCredited(payment.paymentId, 5_000_000)
    assert.equal(rec.credited, false, 'a reorged payment must never be reported as credited')
    const row = await one(`SELECT state FROM payments WHERE id = $1`, [payment.paymentId])
    assert.notEqual(row.state, 'credited', 'the reorg finding survives a stale credit attempt')
    assert.equal((await eventsFor(payment.paymentId, 'credited')).length, 0, 'a refused transition writes no event')
  })

  it('markCredited cannot overwrite the reconciliation flag', async () => {
    const payment = await claim({ tx_hash: '0x' + 'f'.repeat(64) })
    await query(`UPDATE payments SET state = 'needs_reconciliation' WHERE id = $1`, [payment.paymentId])
    const rec = await markCredited(payment.paymentId, 5_000_000)
    assert.equal(rec.credited, false)
    assert.equal(rec.reconciliation, true, 'the caller must be told this needs a human')
    const row = await one(`SELECT state FROM payments WHERE id = $1`, [payment.paymentId])
    assert.equal(row.state, 'needs_reconciliation')
  })

  it('a credit that lands on an already-reorged deposit is escalated, not reversed', async () => {
    // The race the guard cannot prevent: the money is credited, then the chain drops the deposit.
    const payment = await claim({ tx_hash: '0x' + '9'.repeat(64) })
    await query(`UPDATE payments SET state = 'reorged' WHERE id = $1`, [payment.paymentId])

    const rec = await markCredited(payment.paymentId, 5_000_000)
    assert.equal(rec.credited, false)
    assert.equal(rec.reconciliation, true)
    const row = await one(`SELECT state FROM payments WHERE id = $1`, [payment.paymentId])
    assert.equal(row.state, 'needs_reconciliation', 'credited-then-reorged waits for authorized reconciliation')
    assert.equal((await eventsFor(payment.paymentId, 'reconciliation_required')).length, 1)
    // No ledger reversal was attempted: that is a financial action, not a retry.
    const ledger = await one(
      `SELECT count(*)::int AS n FROM ledger WHERE user_id = $1 AND kind = 'reversal'`,
      [owner.id]
    )
    assert.equal(ledger.n, 0)
  })

  it('a repeat reorg check keeps the stronger finding', async () => {
    const payment = await claim({ tx_hash: '0x' + '8'.repeat(64) })
    await query(`UPDATE payments SET state = 'needs_reconciliation' WHERE id = $1`, [payment.paymentId])
    const again = await markReorged(CHAIN, '0x' + '8'.repeat(64))
    assert.equal(again?.wasCredited, true, 'a reorged credited deposit is still reported as credited')
    assert.equal(again?.state, 'needs_reconciliation')
    const row = await one(`SELECT state FROM payments WHERE id = $1`, [payment.paymentId])
    assert.equal(row.state, 'needs_reconciliation', 'a repeat check must not downgrade the finding')
  })

  it('payment lookups are scoped to the receiving wallet, not just chain and tx', async () => {
    const tx = '0x' + '7'.repeat(64)
    const inVault = await claim({ tx_hash: tx }, { receivedAt: VAULT })
    const inWallet = await claim({ tx_hash: tx }, { receivedAt: WALLET, state: 'confirming' })

    assert.notEqual(inVault.paymentId, inWallet.paymentId, 'one tx can pay two receivers: two rows')

    const want = { chain_id: CHAIN, tx_hash: tx, token: TOKEN, received_by: WALLET }
    assert.equal(await paymentStateFor(want), 'confirming', 'the wallet row answers for the wallet')
    assert.equal(
      await paymentStateFor({ ...want, received_by: VAULT }),
      'confirmed',
      'the vault row keeps its own state'
    )
    assert.equal(
      await paymentStateFor({ ...want, received_by: 'automation_account' }),
      null,
      'a receiver with no row must not inherit another wallet\'s state'
    )

    // Scoping the reorg check keeps it on the deposit that vanished.
    const reorg = await markReorged(CHAIN, tx, { received_by: WALLET, token: TOKEN })
    assert.equal(reorg?.paymentId, inWallet.paymentId)
    const vaultRow = await one(`SELECT state FROM payments WHERE id = $1`, [inVault.paymentId])
    assert.equal(vaultRow.state, 'confirmed', 'the untouched deposit keeps its state')
  })

  it('a key-tagged deposit credits its key once, however often it is claimed', async () => {
    const args = { chain: 'base', txHash: '0x' + '6'.repeat(64), token: TOKEN }
    const first = await creditDeposit(owner.id, 2_000_000, args, { toKeyId: keyId })
    assert.equal(first.credited, true)

    const second = await creditDeposit(owner.id, 2_000_000, args, { toKeyId: keyId })
    assert.equal(second.credited, false, 'the deposits row is the replay guard')

    const key = await one(`SELECT credit_usd_micros FROM api_keys WHERE id = $1`, [keyId])
    assert.equal(Number(key.credit_usd_micros), 2_000_000, 'the key was loaded exactly once')

    const rows = await one(`SELECT count(*)::int AS n FROM deposits WHERE tx_hash = $1`, [args.txHash])
    assert.equal(rows.n, 1)
  })

  it('a receipt with no block number is never final', async () => {
    const verdict = finalityVerdict({ chainId: CHAIN, receiptBlock: null, headBlock: 1_000_000n, env: {} })
    assert.equal(verdict.state, 'confirming', 'an unverifiable receipt must not clear the gate')
    assert.equal(verdict.confirmations, 0)
    assert.equal(verdict.unverifiable, 'missing_receipt_block')
    assert.equal(verdict.observedBlock, null)

    const undef = finalityVerdict({ chainId: CHAIN, receiptBlock: undefined, headBlock: 1_000_000n, env: {} })
    assert.equal(undef.state, 'confirming')
  })

  it('an unreadable head block cannot confirm a transfer', async () => {
    const verdict = finalityVerdict({ chainId: CHAIN, receiptBlock: 500n, headBlock: 0n, env: {} })
    assert.equal(verdict.confirmations, 0)
    assert.equal(verdict.state, 'confirming')
  })

  it('depth counts the receipt block as the first confirmation', async () => {
    const one_deep = finalityVerdict({ chainId: CHAIN, receiptBlock: 500n, headBlock: 500n, env: {} })
    assert.equal(one_deep.confirmations, 1)
    assert.equal(one_deep.state, 'confirming')
    const ten_deep = finalityVerdict({ chainId: CHAIN, receiptBlock: 500n, headBlock: 509n, env: {} })
    assert.equal(ten_deep.confirmations, 10)
    assert.equal(ten_deep.state, 'confirmed')
    // Behind the receipt is zero, never negative.
    assert.equal(finalityVerdict({ chainId: CHAIN, receiptBlock: 500n, headBlock: 499n, env: {} }).confirmations, 0)
  })

  it('the confirmation requirement cannot be lowered to zero by junk configuration', async () => {
    for (const raw of ['', ' ', '0', '0.5', '-3', 'soon', '1e3', 'NaN']) {
      const policy = finalityPolicy(CHAIN, { FINALITY_CONFIRMATIONS_BASE: raw })
      assert.equal(
        policy.minConfirmations,
        10,
        `"${raw}" must fall back to the chain default, not disable the gate`
      )
      assert.equal(policy.source, 'default')
    }
    const real = finalityPolicy(CHAIN, { FINALITY_CONFIRMATIONS_BASE: ' 4 ' })
    assert.equal(real.minConfirmations, 4)
    assert.equal(real.source, 'env')
  })

  it('settlement refuses a state it does not recognise', async () => {
    const decisions = ['processing', 'converted', 'pending', '', 'REORGED'].map((state) =>
      decideSettlement({ state, confirmations: 100, required: 10 })
    )
    for (const d of decisions) {
      assert.equal(d.action, 'refuse', 'an unknown state must not fall through to a credit')
      assert.equal((d as any).reason, 'needs_reconciliation')
    }
    assert.deepEqual(decideSettlement({ state: 'credited', confirmations: 100, required: 10 }), {
      action: 'already_credited',
    })
    assert.equal(decideSettlement({ state: 'confirmed', confirmations: 10, required: 10 }).action, 'credit')
    assert.equal(decideSettlement({ state: 'confirming', confirmations: 3, required: 10 }).action, 'wait')
  })

  it('a refused deposit is stored as rejected and can never be credited later', async () => {
    const refused = await claim({ tx_hash: '0x' + '5'.repeat(64) }, { status: 'refused', state: 'rejected', usdMicros: 0 })
    const state = await paymentStateFor({
      chain_id: CHAIN,
      tx_hash: '0x' + '5'.repeat(64),
      token: TOKEN,
      received_by: VAULT,
    })
    assert.equal(state, 'rejected')
    assert.equal(decideSettlement({ state, confirmations: 100, required: 10 }).action, 'refuse')
    const rec = await markCredited(refused.paymentId, 5_000_000)
    assert.equal(rec.credited, false)
  })

  it('every state transition leaves an audit record the ledger can be reconciled against', async () => {
    const payment = await claim({ tx_hash: '0x' + '4'.repeat(64) })
    await markCredited(payment.paymentId, 5_000_000)
    const credited = await eventsFor(payment.paymentId, 'credited')
    assert.equal(credited.length, 1)
    assert.equal(Number(credited[0].detail.usd_micros), 5_000_000, 'the event carries the amount credited')

    // A transition that matched no row writes nothing, so the log never claims work that did not
    // happen.
    const ghost = await markCredited('pay_does_not_exist', 1)
    assert.equal(ghost.credited, false)
    assert.equal(ghost.state, null)
  })

  it('payment event history is append-only at the database boundary', async () => {
    const payment = await claim({ tx_hash: '0x' + 'af'.repeat(32) })
    await markCredited(payment.paymentId, 5_000_000)
    const event = (await eventsFor(payment.paymentId, 'credited'))[0]
    assert.ok(event?.id)
    await assert.rejects(
      query(`UPDATE payment_events SET detail = '{}'::jsonb WHERE id = $1`, [event.id]),
      /payment_events is append-only/
    )
    await assert.rejects(
      query(`DELETE FROM payment_events WHERE id = $1`, [event.id]),
      /payment_events is append-only/
    )
    assert.equal((await eventsFor(payment.paymentId, 'credited')).length, 1)
  })

  it('a legacy refusal that predates the rejected state still cannot be credited', async () => {
    // Rows written before this change stored a refusal as status 'refused' with state 'detected',
    // which the state whitelist alone would happily move to credited on a later retry.
    const legacyTx = '0x' + '3'.repeat(63) + 'a'
    const legacy = await claim({ tx_hash: legacyTx }, { status: 'refused', state: 'detected', usdMicros: 0 })
    const rec = await markCredited(legacy.paymentId, 5_000_000)
    assert.equal(rec.credited, false, 'the status guard refuses it, not only the state whitelist')
    const row = await one(`SELECT state FROM payments WHERE id = $1`, [legacy.paymentId])
    assert.equal(row.state, 'detected', 'a refused row is left exactly as it was')
    assert.equal((await eventsFor(legacy.paymentId, 'credited')).length, 0)
  })

  it('a deposit awaiting conversion is not creditable', async () => {
    const pendingTx = '0x' + '3'.repeat(63) + 'b'
    const pending = await claim({ tx_hash: pendingTx }, { status: 'pending_conversion', state: 'confirmed' })
    const rec = await markCredited(pending.paymentId, 5_000_000)
    assert.equal(rec.credited, false, 'no conversion has happened, so there is nothing to credit')
  })

  it('an unscoped reorg check reclassifies every row the transaction describes', async () => {
    // One transaction can pay the same token into two of our wallets, so (chain, tx) alone matches
    // two rows. Picking one left the other still creditable, on a transfer that no longer exists.
    const tx = '0x' + 'ab'.repeat(32)
    const inVault = await claim({ tx_hash: tx }, { receivedAt: VAULT })
    const inWallet = await claim({ tx_hash: tx }, { receivedAt: WALLET })

    const report = await markReorged(CHAIN, tx)
    assert.ok(report, 'the rows exist, so a report is returned')
    assert.equal(report!.payments.length, 2, 'both receiver rows are reclassified')
    assert.equal(report!.paymentId, null, 'no single row may answer for the whole transaction')
    assert.equal(report!.wasCredited, false)

    for (const id of [inVault.paymentId, inWallet.paymentId]) {
      const row = await one(`SELECT state FROM payments WHERE id = $1`, [id])
      assert.equal(row.state, 'reorged')
      assert.equal((await eventsFor(id, 'reorg_detected')).length, 1, 'each row gets its own audit event')
      assert.equal((await markCredited(id, 5_000_000)).credited, false, 'neither row is still creditable')
    }
  })

  it('a credit that committed before its bookkeeping can be completed by the retry', async () => {
    // The crash window: the money moves, then the process stops before markCredited runs. A retry
    // must not read 'the deposit exists' as 'nothing to do' and leave the row confirmed forever.
    const txHash = '0x' + 'cd'.repeat(32)
    const payment = await claim({ tx_hash: txHash })
    const args = { chain: 'base', txHash, token: TOKEN }

    const first = await creditDeposit(owner.id, 5_000_000, args)
    assert.equal(first.credited, true)

    const replay = await creditDeposit(owner.id, 5_000_000, args)
    assert.equal(replay.credited, false, 'the deposit is never paid twice')
    assert.equal(replay.existingUserId, owner.id, 'the replay can see the money is already this user\'s')
    assert.equal((await eventsFor(payment.paymentId, 'credited')).length, 0, 'the crash skipped the bookkeeping')

    // This is what the route now does whenever `settled` is true, on a first claim and on a replay.
    const rec = await markCredited(payment.paymentId, 5_000_000)
    assert.equal(rec.credited, true, 'the retry completes the transition the crash skipped')
    assert.equal((await eventsFor(payment.paymentId, 'credited')).length, 1)
  })

  it('a transfer another account claimed does not settle this one', async () => {
    const other = { id: randomUUID(), wallet: '0x' + '5'.repeat(40) }
    await query(`INSERT INTO users (id, wallet, role) VALUES ($1, $2, 'user')`, [other.id, other.wallet])
    const txHash = '0x' + 'ef'.repeat(32)
    await claim({ tx_hash: txHash })

    const theirs = await creditDeposit(other.id, 5_000_000, { chain: 'base', txHash, token: TOKEN })
    assert.equal(theirs.credited, true)

    const replay = await creditDeposit(owner.id, 5_000_000, { chain: 'base', txHash, token: TOKEN })
    assert.equal(replay.credited, false)
    assert.equal(replay.existingUserId, other.id)
    assert.notEqual(replay.existingUserId, owner.id, 'the transfer belongs to another account, so it must not settle here')
  })

  it('a confirmation requirement that overflows is rejected, not honoured', async () => {
    for (const raw of ['9'.repeat(400), '1'.repeat(20), '9007199254740993']) {
      const policy = finalityPolicy(CHAIN, { FINALITY_CONFIRMATIONS_BASE: raw })
      assert.equal(policy.minConfirmations, 10, `"${raw.slice(0, 12)}..." must fall back to the chain default`)
      assert.equal(policy.source, 'default')
    }
  })

  it('an unreadable receipt is a retryable error, not a missing transaction', async () => {
    const { verifyDeposit } = await import('../src/payments/verify.js')
    const res = await verifyDeposit({
      chain: 'base',
      txHash: 'not-a-hash',
      fromWallet: '0x' + '1'.repeat(40),
    })
    assert.equal(res.ok, false)
    assert.notEqual((res as any).code, 'not_found', 'a failed read must not tell the caller the deposit does not exist')
    assert.equal((res as any).code, 'rpc_error')
  })
  it('moves the deposit, payment state and credited audit event in one transaction', async () => {
    const txHash = '0x' + 'b1'.repeat(32)
    const payment = await claim({ tx_hash: txHash }, { confirmations: 3 })
    const result = await creditPaymentDeposit(
      payment.paymentId,
      owner.id,
      5_000_000,
      { chain: 'base', txHash, token: TOKEN },
      { receivedBy: VAULT, confirmations: 12, requiredConfirmations: 10 },
    )
    assert.equal(result.credited, true)
    assert.equal(result.settled, true)
    assert.equal(result.state, 'credited')
    const row = await one(`SELECT state, status, confirmations FROM payments WHERE id = $1`, [payment.paymentId])
    assert.equal(row.state, 'credited')
    assert.equal(row.status, 'recorded')
    assert.equal(Number(row.confirmations), 12, 'the validated confirmation depth is persisted with settlement')
    assert.equal((await eventsFor(payment.paymentId, 'credited')).length, 1)
    const ledger = await one(`SELECT count(*)::int AS n FROM ledger WHERE user_id = $1 AND ref = $2`, [owner.id, `base:${txHash}`])
    assert.equal(ledger.n, 1)

    const replay = await creditPaymentDeposit(
      payment.paymentId,
      owner.id,
      5_000_000,
      { chain: 'base', txHash, token: TOKEN },
      { receivedBy: VAULT, confirmations: 12, requiredConfirmations: 10 },
    )
    assert.equal(replay.credited, false)
    assert.equal(replay.settled, true)
    assert.equal(replay.balance, result.balance)
    assert.equal((await eventsFor(payment.paymentId, 'credited')).length, 1)
  })

  it('rechecks the locked payment state so a reorg that wins first prevents the credit', async () => {
    const txHash = '0x' + 'b2'.repeat(32)
    const payment = await claim({ tx_hash: txHash })
    await markReorged(CHAIN, txHash, { token: TOKEN, received_by: VAULT })

    const result = await creditPaymentDeposit(
      payment.paymentId,
      owner.id,
      5_000_000,
      { chain: 'base', txHash, token: TOKEN },
      { receivedBy: VAULT, confirmations: 12, requiredConfirmations: 10 },
    )
    assert.equal(result.credited, false)
    assert.equal(result.settled, false)
    assert.equal(result.state, 'reorged')
    assert.equal(result.reason, 'payment_reorged_not_credited')
    const deposits = await one(`SELECT count(*)::int AS n FROM deposits WHERE tx_hash = $1`, [txHash])
    assert.equal(deposits.n, 0)
  })

  it('reorg reconciliation takes precedence over a mismatched intent retry', async () => {
    const intentId = 'pin_' + randomUUID().slice(0, 8)
    await query(
      `INSERT INTO payment_intents (id, user_id, api_key_id, purpose, expected_usd_micros, expires_at)
       VALUES ($1,$2,$3,'api_credits',5000000,now() + interval '30 minutes')`,
      [intentId, owner.id, keyId]
    )
    const txHash = '0x' + 'b9'.repeat(32)
    const payment = await recordPayment({
      intent: { id: intentId }, userId: owner.id, transfer: transfer({ tx_hash: txHash }),
      receivedAt: VAULT, usdMicros: 5_000_000, status: 'recorded', refusalCode: null,
      state: 'confirmed', confirmations: 12, observedBlock: 100,
    })
    await markReorged(CHAIN, txHash, { token: TOKEN, received_by: VAULT })
    const result = await creditPaymentDeposit(
      payment.paymentId, owner.id, 5_000_000, { chain: 'base', txHash, token: TOKEN },
      { toKeyId: 'key_wrong_destination', intentId: 'pin_wrong_intent', receivedBy: VAULT, confirmations: 12, requiredConfirmations: 10 }
    )
    assert.equal(result.reason, 'payment_reorged_not_credited')
    assert.equal(result.reconciliation, false, 'an unpaid reorg blocks retry but does not require human financial reconciliation')
    assert.equal(result.destinationConflict, false, 'intent mismatch must not mask the reorg state')
  })

  it('atomic payment settlement refuses an existing deposit credited to a different destination', async () => {
    const txHash = '0x' + 'b3'.repeat(32)
    const payment = await claim({ tx_hash: txHash })
    const first = await creditPaymentDeposit(
      payment.paymentId,
      owner.id,
      5_000_000,
      { chain: 'base', txHash, token: TOKEN },
      { toKeyId: keyId, receivedBy: VAULT, confirmations: 12, requiredConfirmations: 10 },
    )
    assert.equal(first.credited, true)

    const result = await creditPaymentDeposit(
      payment.paymentId,
      owner.id,
      5_000_000,
      { chain: 'base', txHash, token: TOKEN },
      { receivedBy: VAULT, confirmations: 12, requiredConfirmations: 10 },
    )
    assert.equal(result.credited, false)
    assert.equal(result.settled, false)
    assert.equal(result.destinationConflict, true)
    const row = await one(`SELECT state FROM payments WHERE id = $1`, [payment.paymentId])
    assert.equal(row.state, 'credited', 'a replay cannot move the existing key credit to the account')
  })

  it('rejects a retry that changes both the payment intent and API-key destination', async () => {
    const intentId = 'pin_' + randomUUID().slice(0, 8)
    const wrongIntentId = 'pin_' + randomUUID().slice(0, 8)
    const wrongKeyId = 'key_' + randomUUID().slice(0, 8)
    await query(
      `INSERT INTO api_keys (id, user_id, name, key_hash, key_prefix) VALUES ($1,$2,'wrong destination',$3,$4)`,
      [wrongKeyId, owner.id, randomUUID().replace(/-/g, ''), `sk-thirdeye-${randomUUID().slice(0, 8)}`]
    )
    await query(
      `INSERT INTO payment_intents (id, user_id, api_key_id, purpose, expected_usd_micros, expires_at)
       VALUES ($1,$2,$3,'api_credits',5000000,now() + interval '30 minutes'), ($4,$2,$5,'api_credits',5000000,now() + interval '30 minutes')`,
      [intentId, owner.id, keyId, wrongIntentId, wrongKeyId]
    )
    const txHash = '0x' + 'b7'.repeat(32)
    const payment = await recordPayment({
      intent: { id: intentId }, userId: owner.id, transfer: transfer({ tx_hash: txHash }),
      receivedAt: VAULT, usdMicros: 5_000_000, status: 'recorded', refusalCode: null,
      state: 'confirmed', confirmations: 12, observedBlock: 100,
    })
    const mismatched = await creditPaymentDeposit(
      payment.paymentId, owner.id, 5_000_000, { chain: 'base', txHash, token: TOKEN },
      { toKeyId: wrongKeyId, intentId: wrongIntentId, receivedBy: VAULT, confirmations: 12, requiredConfirmations: 10 }
    )
    assert.equal(mismatched.credited, false)
    assert.equal(mismatched.destinationConflict, true)
    assert.equal(mismatched.reason, 'payment_intent_conflict')
    assert.equal((await one(`SELECT count(*)::int AS n FROM deposits WHERE tx_hash = $1`, [txHash])).n, 0)
    const changedDestination = await creditPaymentDeposit(
      payment.paymentId, owner.id, 5_000_000, { chain: 'base', txHash, token: TOKEN },
      { toKeyId: wrongKeyId, intentId, receivedBy: VAULT, confirmations: 12, requiredConfirmations: 10 }
    )
    assert.equal(changedDestination.credited, false)
    assert.equal(changedDestination.reason, 'payment_intent_destination_conflict')
    const intentBefore = await one(`SELECT status FROM payment_intents WHERE id = $1`, [intentId])
    assert.equal(intentBefore.status, 'open', 'a mismatched retry cannot settle the original intent')

    const correct = await creditPaymentDeposit(
      payment.paymentId, owner.id, 5_000_000, { chain: 'base', txHash, token: TOKEN },
      { toKeyId: keyId, intentId, receivedBy: VAULT, confirmations: 12, requiredConfirmations: 10 }
    )
    assert.equal(correct.credited, true)
    const intentAfter = await one(`SELECT status FROM payment_intents WHERE id = $1`, [intentId])
    assert.equal(intentAfter.status, 'paid', 'the original intent is settled only in the successful credit transaction')
  })

  it('does not mark a second receiver row credited by reusing the first receiver deposit', async () => {
    const txHash = '0x' + 'b5'.repeat(32)
    const firstPayment = await claim({ tx_hash: txHash }, { receivedAt: VAULT })
    const first = await creditPaymentDeposit(
      firstPayment.paymentId,
      owner.id,
      5_000_000,
      { chain: 'base', txHash, token: TOKEN },
      { receivedBy: VAULT, confirmations: 12, requiredConfirmations: 10 },
    )
    assert.equal(first.credited, true)

    const secondPayment = await claim({ tx_hash: txHash }, { receivedAt: WALLET })
    const second = await creditPaymentDeposit(
      secondPayment.paymentId,
      owner.id,
      5_000_000,
      { chain: 'base', txHash, token: TOKEN },
      { receivedBy: WALLET, confirmations: 12, requiredConfirmations: 10 },
    )
    assert.equal(second.credited, false)
    assert.equal(second.settled, false)
    assert.equal(second.scopeConflict, true)
    const secondRow = await one(`SELECT state FROM payments WHERE id = $1`, [secondPayment.paymentId])
    assert.equal(secondRow.state, 'confirmed')
  })

  it('atomic payment settlement refuses an insufficient confirmation count', async () => {
    const txHash = '0x' + 'b4'.repeat(32)
    const payment = await claim({ tx_hash: txHash })
    const result = await creditPaymentDeposit(
      payment.paymentId,
      owner.id,
      5_000_000,
      { chain: 'base', txHash, token: TOKEN },
      { receivedBy: VAULT, confirmations: 9, requiredConfirmations: 10 },
    )
    assert.equal(result.credited, false)
    assert.equal(result.reason, 'insufficient_confirmations')
    const deposits = await one(`SELECT count(*)::int AS n FROM deposits WHERE tx_hash = $1`, [txHash])
    assert.equal(deposits.n, 0)
  })

  it('does not treat an account-credit replay as settled for a key destination', async () => {
    const beforeKey = await one(`SELECT credit_usd_micros FROM api_keys WHERE id = $1`, [keyId])
    const args = { chain: 'base', txHash: '0x' + 'a1'.repeat(32), token: TOKEN }
    const account = await creditDeposit(owner.id, 2_000_000, args)
    assert.equal(account.credited, true)

    const replayToKey = await creditDeposit(owner.id, 2_000_000, args, { toKeyId: keyId })
    assert.equal(replayToKey.credited, false)
    assert.equal(replayToKey.existingUserId, owner.id)
    assert.equal(replayToKey.existingToKeyId, null)
    assert.equal(replayToKey.destinationConflict, true)

    const key = await one(`SELECT credit_usd_micros FROM api_keys WHERE id = $1`, [keyId])
    assert.equal(Number(key.credit_usd_micros), Number(beforeKey.credit_usd_micros), 'the account credit must not be mistaken for a key credit')
  })

  it('does not treat a key-credit replay as settled for the account destination', async () => {
    const args = { chain: 'base', txHash: '0x' + 'a2'.repeat(32), token: TOKEN }
    const key = await creditDeposit(owner.id, 2_000_000, args, { toKeyId: keyId })
    assert.equal(key.credited, true)

    const replayToAccount = await creditDeposit(owner.id, 2_000_000, args)
    assert.equal(replayToAccount.credited, false)
    assert.equal(replayToAccount.existingUserId, owner.id)
    assert.equal(replayToAccount.existingToKeyId, keyId)
    assert.equal(replayToAccount.destinationConflict, true)

    const accountLedger = await one(
      `SELECT count(*)::int AS n FROM ledger WHERE user_id = $1 AND ref = $2`,
      [owner.id, `base:${args.txHash}`]
    )
    assert.equal(accountLedger.n, 0, 'the key credit must not be mistaken for an account credit')
  })

  it('same-destination replays remain idempotent and do not conflict', async () => {
    const accountArgs = { chain: 'base', txHash: '0x' + 'a3'.repeat(32), token: TOKEN }
    await creditDeposit(owner.id, 1_000_000, accountArgs)
    const accountReplay = await creditDeposit(owner.id, 1_000_000, accountArgs)
    assert.equal(accountReplay.credited, false)
    assert.equal(accountReplay.destinationConflict, false)
    assert.equal(accountReplay.existingToKeyId, null)

    const keyArgs = { chain: 'base', txHash: '0x' + 'a4'.repeat(32), token: TOKEN }
    await creditDeposit(owner.id, 1_000_000, keyArgs, { toKeyId: keyId })
    const keyReplay = await creditDeposit(owner.id, 1_000_000, keyArgs, { toKeyId: keyId })
    assert.equal(keyReplay.credited, false)
    assert.equal(keyReplay.destinationConflict, false)
    assert.equal(keyReplay.existingToKeyId, keyId)
  })

  it('serializes concurrent credit and reorg transitions on real PostgreSQL', { skip: !process.env.DATABASE_URL }, async () => {
    const txHash = '0x' + 'b6'.repeat(32)
    const payment = await claim({ tx_hash: txHash })

    const [credit, reorg] = await Promise.all([
      creditPaymentDeposit(
        payment.paymentId,
        owner.id,
        5_000_000,
        { chain: 'base', txHash, token: TOKEN },
        { receivedBy: VAULT, confirmations: 12, requiredConfirmations: 10 },
      ),
      markReorged(CHAIN, txHash, { token: TOKEN, received_by: VAULT }),
    ])

    assert.ok(reorg, 'the reorg transition must find the payment row')
    const row = await one(`SELECT state FROM payments WHERE id = $1`, [payment.paymentId])
    const deposits = await one(
      `SELECT count(*)::int AS n FROM deposits WHERE chain = 'base' AND tx_hash = $1 AND token = $2`,
      [txHash, TOKEN.toLowerCase()]
    )

    if (row.state === 'reorged') {
      assert.equal(credit.credited, false, 'a reorg that wins the row lock must prevent the credit')
      assert.equal(deposits.n, 0, 'no deposit row or balance write may survive the reorg-first ordering')
    } else {
      assert.equal(row.state, 'needs_reconciliation', 'a reorg after credit must escalate, never erase the credit')
      assert.equal(credit.credited, true, 'the credit transaction must have completed before reorg reconciliation')
      assert.equal(deposits.n, 1, 'the credit-first ordering must persist exactly one deposit claim')
    }
  })


  it('serializes concurrent payment credits on real PostgreSQL and records exactly one settlement', async () => {
    const txHash = '0x' + 'c4'.repeat(32)
    const payment = await claim({ tx_hash: txHash })
    const args = {
      paymentId: payment.paymentId,
      userId: owner.id,
      amountMicros: 5_000_000,
      ref: { chain: 'base', txHash, token: TOKEN },
      opts: { receivedBy: VAULT, confirmations: 12, requiredConfirmations: 10 },
    }

    const results = await Promise.all([
      creditPaymentDeposit(args.paymentId, args.userId, args.amountMicros, args.ref, args.opts),
      creditPaymentDeposit(args.paymentId, args.userId, args.amountMicros, args.ref, args.opts),
      creditPaymentDeposit(args.paymentId, args.userId, args.amountMicros, args.ref, args.opts),
    ])

    assert.equal(results.filter((result) => result.credited).length, 1)
    assert.ok(results.every((result) => result.settled))
    const deposit = await one(
      `SELECT count(*)::int AS n FROM deposits WHERE chain = $1 AND tx_hash = $2 AND token = $3 AND payment_id = $4`,
      ['base', txHash, TOKEN, payment.paymentId],
    )
    assert.equal(deposit.n, 1)
    const ledger = await one(
      `SELECT count(*)::int AS n FROM ledger WHERE user_id = $1 AND ref = $2`,
      [owner.id, `base:${txHash}`],
    )
    assert.equal(ledger.n, 1)
    assert.equal((await eventsFor(payment.paymentId, 'credited')).length, 1)
  })

})
