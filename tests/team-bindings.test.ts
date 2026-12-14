delete process.env.PREVIEW_DATABASE_URL
delete process.env.DATABASE_URL
delete process.env.DATABASE_URL_UNPOOLED
process.env.PGLITE_DIR = 'memory://'
process.env.THIRDEYE_TEAM_ROLE_BINDINGS_ENABLED = 'true'
process.env.THIRDEYE_TEAM_ROLE_BINDINGS_ENV = 'staging'

import { describe, it, before } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

const { migrate, query } = await import('../src/db/index.js')
const { createTask } = await import('../src/agents/tasks.js')
const { storeArtifact } = await import('../src/agents/artifacts.js')
const {
  bindTeamAgentRole,
  resolveTeamAgentBinding,
  assignTaskToTeamRole,
  claimTeamTask,
  renewTeamTaskLease,
  recoverExpiredTeamTask,
  readTeamTask,
  completeTeamTask,
  readTeamTaskArtifact,
  TeamBindingError,
  revokeTeamAgentRoleBinding,
} = await import('../src/agents/team-bindings.js')

describe('canonical team-agent role bindings', () => {
  const ownerId = randomUUID()
  const suffix = randomUUID().replace(/-/g, '').slice(0, 10)
  const principals: Record<string, { agentId: string; keyId: string }> = {}
  let activeQaKeyId = ''

  before(async () => {
    await migrate()
    await query('INSERT INTO users (id, wallet, role) VALUES ($1,$2,$3)', [
      ownerId, `0x${'a'.repeat(39)}${suffix.slice(0, 1)}`, 'user',
    ])
    for (const role of ['hermes', 'qa', 'sentinel']) {
      const agentId = `runtime_${role}_${suffix}`
      const keyId = `key_${role}_${suffix}`
      principals[role] = { agentId, keyId }
      await query(
        `INSERT INTO agents (id, user_id, name, system_prompt, model, status)
         VALUES ($1,$2,$3,$4,'thirdeye-mock','active')`,
        [agentId, ownerId, role.toUpperCase(), 'test runtime principal']
      )
      await query(
        `INSERT INTO api_keys (id, user_id, name, key_hash, key_prefix, scope)
         VALUES ($1,$2,$3,$4,$5,'api')`,
        [keyId, ownerId, `${role} test key`, `hash_${role}_${suffix}`, `sk-test-${role}`]
      )
    }
    await bindTeamAgentRole({
      teamAgentId: 'tdt_hermes', ownerUserId: ownerId,
      runtimeAgentId: principals.hermes.agentId, apiKeyId: principals.hermes.keyId,
    })
    await bindTeamAgentRole({
      teamAgentId: 'tdt_qa', ownerUserId: ownerId,
      runtimeAgentId: principals.qa.agentId, apiKeyId: principals.qa.keyId,
    })
    await bindTeamAgentRole({
      teamAgentId: 'tdt_sentinel', ownerUserId: ownerId,
      runtimeAgentId: principals.sentinel.agentId, apiKeyId: principals.sentinel.keyId,
    })
  })

  it('loads the canonical twelve role definitions from the team charter', async () => {
    const rows = await (await query('SELECT id FROM team_agent_roles ORDER BY id')).rows
    assert.equal(rows.length, 12)
    assert.ok(rows.some((r: any) => r.id === 'tdt_agent-engineer'))
    assert.ok(rows.some((r: any) => r.id === 'tdt_blockchain'))
  })

  it('binds a role to one owner-matched runtime agent and dedicated API key', async () => {
    const binding = await resolveTeamAgentBinding(principals.qa.keyId)
    assert.equal(binding?.team_agent_id, 'tdt_qa')
    assert.equal(binding?.runtime_agent_id, principals.qa.agentId)
    assert.equal(binding?.owner_user_id, ownerId)
    assert.equal(binding?.independent_verification, true)
    assert.equal(await resolveTeamAgentBinding('unknown-key'), null)
  })

  it('does not allow one API key or runtime agent to be rebound to another role', async () => {
    await assert.rejects(
      () => bindTeamAgentRole({
        teamAgentId: 'tdt_backend', ownerUserId: ownerId,
        runtimeAgentId: principals.qa.agentId, apiKeyId: `unbound_${suffix}`,
      }),
      (error: any) => error instanceof TeamBindingError && error.code === 'principal_owner_mismatch'
    )
  })

  it('allows HERMES to assign a task only to a bound team role and that role alone to claim it', async () => {
    const task = await createTask({
      correlationId: `corr_${suffix}`, title: 'verify a role-scoped task',
      instruction: 'run the test and return evidence',
    })
    assert.equal(await assignTaskToTeamRole(principals.hermes.keyId, task.id, 'tdt_qa'), true)
    assert.equal(await claimTeamTask(principals.sentinel.keyId, task.id), null)
    assert.equal(await readTeamTask(principals.sentinel.keyId, task.id), null)
    const claimed = await claimTeamTask(principals.qa.keyId, task.id)
    assert.equal((await readTeamTask(principals.qa.keyId, task.id))?.id, task.id)
    assert.equal(claimed?.owner_agent_id, principals.qa.agentId)
    assert.equal(claimed?.owner_team_agent_id, 'tdt_qa')
    assert.equal(claimed?.user_id, ownerId)
  })

  it('allows exactly one winner when two concurrent claims race for the same task', async () => {
    const task = await createTask({
      correlationId: `corr_race_${suffix}`, title: 'concurrent task claim',
      instruction: 'prove atomic claim ownership under concurrent requests',
    })
    assert.equal(await assignTaskToTeamRole(principals.hermes.keyId, task.id, 'tdt_qa'), true)
    const claims = await Promise.all([
      claimTeamTask(principals.qa.keyId, task.id),
      claimTeamTask(principals.qa.keyId, task.id),
    ])
    assert.equal(claims.filter(Boolean).length, 1)
    assert.equal(claims.filter((claim) => claim === null).length, 1)
    const stored = await readTeamTask(principals.qa.keyId, task.id)
    assert.equal(stored?.owner_agent_id, principals.qa.agentId)
    assert.equal(stored?.status, 'in_progress')
  })

  it('scopes artifact reads to the exact task and assigned role', async () => {
    const task = await createTask({
      correlationId: `corr_art_${suffix}`, title: 'artifact authorization',
      instruction: 'verify task-scoped artifact access',
    })
    await assignTaskToTeamRole(principals.hermes.keyId, task.id, 'tdt_qa')
    await claimTeamTask(principals.qa.keyId, task.id)
    const artifact = await storeArtifact({
      userId: ownerId, taskId: task.id, correlationId: task.correlation_id,
      kind: 'test_report', content: 'QA evidence',
    })
    await query(`UPDATE agent_tasks SET status = 'completed', artifacts = $2::jsonb, lease_token = NULL, lease_expires_at = NULL WHERE id = $1`,
      [task.id, JSON.stringify([artifact.id])])
    assert.equal((await readTeamTaskArtifact(principals.qa.keyId, artifact.id))?.id, artifact.id)
    assert.equal(await readTeamTaskArtifact(principals.sentinel.keyId, artifact.id), null)
  })

  it('renews only the current unexpired lease and refuses stale generations', async () => {
    const task = await createTask({
      correlationId: `corr_renew_${suffix}`, title: 'renew lease',
      instruction: 'renew a current claim lease without changing its generation',
    })
    await assignTaskToTeamRole(principals.hermes.keyId, task.id, 'tdt_qa')
    const claim = await claimTeamTask(activeQaKeyId || principals.qa.keyId, task.id)
    assert.ok(claim)
    const renewed = await renewTeamTaskLease(activeQaKeyId || principals.qa.keyId, task.id, {
      leaseToken: claim.lease_token, claimGeneration: claim.claim_generation,
    })
    assert.ok(renewed)
    assert.equal(renewed.claim_generation, claim.claim_generation)
    assert.ok(new Date(renewed.lease_expires_at).getTime() > new Date(claim.lease_expires_at).getTime())
    assert.equal(await renewTeamTaskLease(activeQaKeyId || principals.qa.keyId, task.id, {
      leaseToken: 'stale-token', claimGeneration: claim.claim_generation,
    }), null)
  })

  it('recovers only expired claims through HERMES and increments the next claim generation', async () => {
    const task = await createTask({
      correlationId: `corr_recover_${suffix}`, title: 'recover expired lease',
      instruction: 'recover only after the prior lease has expired',
    })
    await assignTaskToTeamRole(principals.hermes.keyId, task.id, 'tdt_qa')
    const first = await claimTeamTask(activeQaKeyId || principals.qa.keyId, task.id)
    assert.ok(first)
    await query(`UPDATE agent_tasks SET lease_expires_at = now() - interval '1 second' WHERE id = $1`, [task.id])
    await assert.rejects(() => recoverExpiredTeamTask(principals.sentinel.keyId, task.id),
      (error: any) => error instanceof TeamBindingError && error.code === 'dispatch_forbidden')
    const recovered = await recoverExpiredTeamTask(principals.hermes.keyId, task.id)
    assert.equal(recovered?.status, 'blocked')
    assert.equal(recovered?.owner_agent_id, null)
    assert.equal(recovered?.owner_team_agent_id, 'tdt_qa')
    const second = await claimTeamTask(activeQaKeyId || principals.qa.keyId, task.id)
    assert.ok(second)
    assert.equal(second.claim_generation, first.claim_generation + 1)
    assert.equal(await completeTeamTask(activeQaKeyId || principals.qa.keyId, task.id, { stale: true }, undefined, {
      leaseToken: first.lease_token, claimGeneration: first.claim_generation,
    }), null)
  })

  it('allows the next assigned stage to read only its direct predecessor artifact', async () => {
    const producer = await createTask({
      correlationId: `corr_handoff_${suffix}`, title: 'producer task',
      instruction: 'produce an artifact for the next stage',
    })
    await assignTaskToTeamRole(principals.hermes.keyId, producer.id, 'tdt_qa')
    const producerClaim = await claimTeamTask(activeQaKeyId || principals.qa.keyId, producer.id)
    assert.ok(producerClaim)
    const artifact = await storeArtifact({
      userId: ownerId, taskId: producer.id, correlationId: producer.correlation_id,
      kind: 'test_report', content: 'QA report consumed by SENTINEL',
    })
    await query(`UPDATE agent_tasks SET artifacts = $2::jsonb, status = 'completed', lease_token = NULL, lease_expires_at = NULL WHERE id = $1`,
      [producer.id, JSON.stringify([artifact.id])])
    const consumer = await createTask({
      correlationId: producer.correlation_id, pipelineId: 'job-resolution',
      stageId: 'challenge', title: 'consumer task', instruction: 'review upstream evidence',
      parentTaskId: producer.id, artifacts: [artifact.id],
    })
    await assignTaskToTeamRole(principals.hermes.keyId, consumer.id, 'tdt_sentinel')
    await claimTeamTask(principals.sentinel.keyId, consumer.id)
    assert.equal((await readTeamTaskArtifact(principals.sentinel.keyId, artifact.id, consumer.id))?.id, artifact.id)
    assert.equal(await readTeamTaskArtifact(principals.hermes.keyId, artifact.id), null)
  })

  it('requires the bound owner role to complete its claimed task', async () => {
    const task = await createTask({
      correlationId: `corr_done_${suffix}`, title: 'complete role task',
      instruction: 'submit result',
    })
    await assignTaskToTeamRole(principals.hermes.keyId, task.id, 'tdt_qa')
    const claim = await claimTeamTask(principals.qa.keyId, task.id)
    assert.ok(claim)
    assert.equal(await completeTeamTask(principals.sentinel.keyId, task.id, { verdict: 'pass' }, undefined, {
      leaseToken: claim.lease_token, claimGeneration: claim.claim_generation,
    }), null)
    const done = await completeTeamTask(principals.qa.keyId, task.id, { verdict: 'pass' }, undefined, {
      leaseToken: claim.lease_token, claimGeneration: claim.claim_generation,
    })
    assert.equal(done?.status, 'completed')
    assert.deepEqual(done?.result, { verdict: 'pass' })
  })

  it('revokes a role fail-closed and permits only an explicit audited rebind', async () => {
    assert.equal(await revokeTeamAgentRoleBinding('tdt_qa', ownerId), true)
    assert.equal(await resolveTeamAgentBinding(principals.qa.keyId), null)
    const replacementKeyId = `key_qa_rebound_${suffix}`
    await query(
      `INSERT INTO api_keys (id, user_id, name, key_hash, key_prefix, scope)
       VALUES ($1,$2,'QA replacement key',$3,'sk-test-qa-rebind','api')`,
      [replacementKeyId, ownerId, `hash_qa_rebound_${suffix}`]
    )
    const rebound = await bindTeamAgentRole({
      teamAgentId: 'tdt_qa', ownerUserId: ownerId,
      runtimeAgentId: principals.qa.agentId, apiKeyId: replacementKeyId,
    })
    assert.equal(rebound.api_key_id, replacementKeyId)
    assert.equal(rebound.status, 'active')
    activeQaKeyId = replacementKeyId
    assert.equal(await resolveTeamAgentBinding(principals.qa.keyId), null)
  })

  it('fences role-bound completion with the exact claim lease and generation', async () => {
    const task = await createTask({
      correlationId: `corr_fence_${suffix}`, title: 'lease-fenced role task',
      instruction: 'only the current claim generation may complete this task',
    })
    assert.equal(await assignTaskToTeamRole(principals.hermes.keyId, task.id, 'tdt_qa'), true)
    const claimed = await claimTeamTask(activeQaKeyId || principals.qa.keyId, task.id)
    assert.ok(claimed)
    assert.equal(typeof claimed.lease_token, 'string')
    assert.ok(claimed.lease_token.length >= 32)
    assert.equal(claimed.claim_generation, 1)
    assert.ok(new Date(claimed.lease_expires_at).getTime() > Date.now())

    const staleCompletion = await (completeTeamTask as any)(
      activeQaKeyId || principals.qa.keyId, task.id, { verdict: 'stale' }, undefined,
      { leaseToken: 'stale-lease-token', claimGeneration: 1 },
    )
    assert.equal(staleCompletion, null)
    assert.equal((await readTeamTask(activeQaKeyId || principals.qa.keyId, task.id))?.status, 'in_progress')

    const completed = await (completeTeamTask as any)(
      activeQaKeyId || principals.qa.keyId, task.id, { verdict: 'current' }, undefined,
      { leaseToken: claimed.lease_token, claimGeneration: claimed.claim_generation },
    )
    assert.equal(completed?.status, 'completed')
    assert.deepEqual(completed?.result, { verdict: 'current' })
  })

})
