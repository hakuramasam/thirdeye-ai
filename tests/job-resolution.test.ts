process.env.PGLITE_DIR = 'memory://'
process.env.THIRDEYE_TEAM_ROLE_BINDINGS_ENABLED = 'true'
process.env.THIRDEYE_TEAM_ROLE_BINDINGS_ENV = 'staging'

import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'

const { migrate, query, one } = await import('../src/db/index.js')
const { createTask } = await import('../src/agents/tasks.js')
const { bindTeamAgentRole } = await import('../src/agents/team-bindings.js')
const {
  JOB_RESOLUTION_WORKFLOW,
  JOB_RESOLUTION_PIPELINE_ID,
  StageOrderError,
  jobStages,
  jobStageIds,
  nextStageId,
  getJobStage,
  validateJobWorkflow,
  openJob,
  advanceJob,
  walkJob,
  dispatchJob,
  readJob,
  frontierStage,
} = await import('../src/agents/job-resolution.js')

/**
 * `team/workflows/job-resolution.workflow.json` was dead config: valid JSON that no `src/` module
 * imported, so its nine steps could be followed or ignored with no durable trace either way.
 * These tests are the proof that it is now the queue — the file on disk and the imported document
 * agree, the validator refuses the shapes that would make a walk ambiguous, a simulated job
 * produces one completed row per stage in declared order, and a jump is refused rather than
 * quietly accepted.
 *
 * Every row carries a run-scoped correlation prefix and is deleted afterwards, so the file can run
 * twice against a file-backed PGlite directory without inheriting state from the first run.
 */
describe('PH2-005 job resolution queue', () => {
  const runId = randomUUID()
  const correlationPrefix = `corr_jobres_${runId}_`
  let jobSeq = 0

  function nextCorrelation(): string {
    jobSeq += 1
    return `${correlationPrefix}${jobSeq}`
  }

  before(async () => {
    await migrate()
  })

  after(async () => {
    await query(`DELETE FROM agent_tasks WHERE correlation_id LIKE $1`, [`${correlationPrefix}%`])
    const left = (await one(`SELECT count(*)::int AS n FROM agent_tasks WHERE correlation_id LIKE $1`, [
      `${correlationPrefix}%`,
    ])) as { n: number }
    assert.equal(left.n, 0, 'the test should clean up after itself')
  })


  it('dispatches persisted stages through the real runner and stops at the production-release owner gate', async () => {
    const correlationId = nextCorrelation()
    const userId = randomUUID()
    const wallet = `0x${'9'.repeat(40)}`
    const user = { id: userId, wallet, role: 'user', created_at: new Date().toISOString() } as any
    await query(`INSERT INTO users (id, wallet, role) VALUES ($1,$2,'user')`, [userId, wallet])

    const owners = [...new Set(jobStages().map((stage) => stage.owner))]
    const rolePrincipals: Record<string, { agentId: string; keyId: string }> = {}
    for (const owner of owners) {
      const agentId = `runtime_${owner}_${runId.slice(0, 8)}`
      const keyId = `key_${owner}_${runId.slice(0, 8)}`
      rolePrincipals[owner] = { agentId, keyId }
      await query(
        `INSERT INTO agents (id, user_id, name, system_prompt, model, can_delegate, repo_access, budget_usd_micros, max_steps, status)
         VALUES ($1,$2,$3,'execute only the assigned stage','stub-model',false,'none',100000,2,'active')`,
        [agentId, userId, owner]
      )
      await query(
        `INSERT INTO api_keys (id, user_id, name, key_hash, key_prefix, scope)
         VALUES ($1,$2,$3,$4,$5,'api')`,
        [keyId, userId, `${owner} test key`, `hash_${owner}_${runId}`, `sk-test-${owner}`]
      )
      await bindTeamAgentRole({
        teamAgentId: owner as any, ownerUserId: userId, runtimeAgentId: agentId, apiKeyId: keyId,
      })
    }

    let artifactReads = 0
    let testStageArtifactReads = 0
    let readCallId = 0
    const llm: any = {
      call: async (params: any) => {
        const userMessage = params.messages?.find((message: any) => message.role === 'user')
        const instruction = String(userMessage?.content ?? '')
        const artifactIds = [...instruction.matchAll(/art_[0-9a-f]{20}/g)].map((match: RegExpMatchArray) => match[0])
        const toolMessages = params.messages?.filter((message: any) => message.role === 'tool') ?? []
        const missing = artifactIds.filter((id: string) => !toolMessages.some((message: any) => String(message.content ?? '').includes(id)))
        if (missing.length > 0) {
          const calls = missing.map((id: string) => ({
            id: `read_artifact_${++readCallId}`, type: 'function' as const,
            function: { name: 'read_artifact', arguments: JSON.stringify({ id }) },
          }))
          return { content: '', tool_calls: calls, prompt_tokens: 1, completion_tokens: 1 }
        }
        if (artifactIds.length > 0) {
          artifactReads += artifactIds.length
          if (instruction.includes('Stage 5/9 "test"')) testStageArtifactReads = artifactIds.length
          for (const message of toolMessages) {
            if (artifactIds.some((id: string) => String(message.content ?? '').includes(id))) {
              const read = JSON.parse(String(message.content))
              assert.ok(read.content, 'artifact read tool must return the complete persisted evidence body')
            }
          }
        }
        return { content: 'stage evidence: verified by runner', prompt_tokens: 1, completion_tokens: 1 }
      },
    }
    let cancelRequested = false
    const cancelledRun = await dispatchJob(
      { correlationId, title: 'integration lifecycle smoke test' },
      user,
      {
        llm: { call: async () => {
          cancelRequested = true
          return { content: 'cancel after this model response', prompt_tokens: 1, completion_tokens: 1 }
        } },
        shouldStop: () => cancelRequested,
      }
    )
    assert.equal(cancelledRun.completed, false, 'a cancelled stage must not be reported complete')
    assert.equal(cancelledRun.rows[0].status, 'in_progress', 'cancellation must leave the lease fenced for expiry recovery')
    const cancelledGeneration = Number(cancelledRun.rows[0].claim_generation)
    await query(`UPDATE agent_tasks SET lease_expires_at = now() - interval '1 second' WHERE id = $1`, [cancelledRun.rows[0].id])

    const result = await dispatchJob(
      { correlationId, title: 'integration lifecycle smoke test' },
      user,
      { llm, allowWrite: false }
    )

    assert.ok(Number((await readJob(correlationId))[0].claim_generation) > cancelledGeneration,
      'a restarted dispatcher must recover the expired lease with a new claim generation')
    assert.ok(artifactReads >= 1, 'downstream specialists must invoke read_artifact on predecessor evidence')
    assert.equal(testStageArtifactReads, 2, 'QA test stage must receive both pull_request and acceptance_criteria artifacts')
    assert.equal(result.completed, false, 'production release must remain owner-gated')
    assert.deepEqual(result.stages, jobStageIds().slice(0, 8), 'runner should execute through release readiness and expose the queued release gate')
    const persisted = await readJob(correlationId)
    assert.equal(persisted.length, 8, 'the next release task should be durably queued')
    for (const row of persisted.slice(0, 7)) {
      assert.equal(row.status, 'completed', `${row.stage_id} must complete through the runner`)
      assert.equal(row.owner_agent_id, rolePrincipals[String(row.owner_team_agent_id)].agentId)
      assert.equal(row.owner_team_agent_id, jobStages().find((stage) => stage.id === row.stage_id)?.owner)
      const artifacts = await query(
        `SELECT id, kind, task_id, stage_id, pipeline_id FROM agent_artifacts WHERE user_id = $1 AND task_id = $2`,
        [userId, row.id]
      )
      assert.equal(artifacts.rowCount, 1, `${row.stage_id} must persist one addressable runner artifact`)
      assert.equal(artifacts.rows[0].stage_id, row.stage_id)
      assert.equal(artifacts.rows[0].kind, jobStages().find((stage) => stage.id === row.stage_id)?.produces)
      assert.equal(artifacts.rows[0].pipeline_id, JOB_RESOLUTION_PIPELINE_ID)
      assert.deepEqual(row.artifacts, [artifacts.rows[0].id], 'task must persist its addressable artifact reference')
    }
    assert.equal(persisted[7].stage_id, 'release')
    assert.equal(persisted[7].status, 'queued', 'no production release runs without explicit owner approval')
    const replay = await dispatchJob(
      { correlationId, title: 'integration lifecycle smoke test' },
      user,
      { llm, allowWrite: false }
    )
    assert.equal(replay.rows.length, 8, 're-dispatch must resume the same job rather than duplicate stage rows')
    assert.equal((await readJob(correlationId)).length, 8)

    await query(`DELETE FROM agent_artifacts WHERE user_id = $1`, [userId])
    await query(`DELETE FROM agent_runs WHERE user_id = $1`, [userId])
    await query(`DELETE FROM team_agent_bindings WHERE owner_user_id = $1`, [userId])
    await query(`DELETE FROM api_keys WHERE user_id = $1`, [userId])
    await query(`DELETE FROM agents WHERE user_id = $1`, [userId])
    await query(`DELETE FROM users WHERE id = $1`, [userId])
  })

  it('loads the workflow file from team/workflows and agrees with the file on disk', () => {
    const onDisk = JSON.parse(
      readFileSync(new URL('../team/workflows/job-resolution.workflow.json', import.meta.url), 'utf8')
    ) as { id: string; steps: Array<{ id: string; owner: string }> }

    assert.equal(JOB_RESOLUTION_WORKFLOW.id, 'job-resolution')
    assert.equal(JOB_RESOLUTION_PIPELINE_ID, 'job-resolution')
    assert.equal(JOB_RESOLUTION_WORKFLOW.id, onDisk.id, 'the imported document must be the file on disk')
    assert.deepEqual(jobStageIds(), onDisk.steps.map((step) => step.id))
    assert.deepEqual(validateJobWorkflow(JOB_RESOLUTION_WORKFLOW), [], 'the shipped workflow must be walkable')
    assert.ok(jobStages().length > 0, 'a queue with no stages is not a queue')
  })

  it('declares unique stage ids', () => {
    const ids = jobStageIds()
    assert.equal(new Set(ids).size, ids.length, 'stage ids must be unique or a row cannot name its stage')

    const duplicated = {
      id: 'job-resolution',
      steps: [
        { n: 1, id: 'intake', owner: 'tdt_hermes', title: 'Intake' },
        { n: 2, id: 'intake', owner: 'tdt_product', title: 'Intake again' },
      ],
    }
    const problems = validateJobWorkflow(duplicated)
    assert.equal(problems.length, 1)
    assert.match(problems[0], /declared twice/)
  })

  it('refuses a stage that names no owner', () => {
    const problems = validateJobWorkflow({
      id: 'job-resolution',
      steps: [{ n: 1, id: 'intake', title: 'Intake' }],
    })
    assert.equal(problems.length, 1)
    assert.match(problems[0], /names no owner/)
  })

  it('refuses a workflow whose declared order is empty or only implied', () => {
    assert.match(validateJobWorkflow({ id: 'job-resolution', steps: [] }).join(' '), /declares no steps/)

    const implied = validateJobWorkflow({
      id: 'job-resolution',
      steps: [
        { id: 'intake', owner: 'tdt_hermes', title: 'Intake' },
        { id: 'design', owner: 'tdt_architect', title: 'Design' },
      ],
    })
    assert.equal(implied.length, 2, 'both missing positions must be reported')
    assert.ok(implied.every((problem) => /declares no position/.test(problem)))

    const reordered = validateJobWorkflow({
      id: 'job-resolution',
      steps: [
        { n: 1, id: 'intake', owner: 'tdt_hermes', title: 'Intake' },
        { n: 3, id: 'design', owner: 'tdt_architect', title: 'Design' },
      ],
    })
    assert.match(reordered.join(' '), /declares n=3 at position 2/)
  })

  it('derives each next stage from the current one, never from a caller argument', () => {
    const ids = jobStageIds()
    assert.equal(nextStageId(ids[0]), ids[1])
    assert.equal(nextStageId(ids[ids.length - 2]), ids[ids.length - 1])
    assert.equal(nextStageId(ids[ids.length - 1]), null, 'the last stage ends the walk')

    // Walking the derivation alone reproduces the declared order exactly.
    const walked: string[] = [ids[0]]
    for (let cursor = nextStageId(ids[0]); cursor; cursor = nextStageId(cursor)) walked.push(cursor)
    assert.deepEqual(walked, ids)
    assert.equal(advanceJob.length, 4, 'advanceJob accepts (taskId, output, ownerAgentId, claim): ownership and claim fencing are explicit; no target-stage argument exists')

    assert.throws(
      () => nextStageId('not_a_stage'),
      (err: any) => err instanceof StageOrderError && err.code === 'stage_unknown'
    )
    assert.equal(getJobStage(null), null)
  })

  it('walks every stage to completion, one completed row per stage', async () => {
    const correlationId = nextCorrelation()
    const visited: string[] = []

    const walked = await walkJob(
      { correlationId, title: 'Build a wallet management dashboard', priority: 'high' },
      (stage) => {
        visited.push(stage.id)
        return { stage: stage.id, verdict: 'pass' }
      }
    )

    assert.equal(walked.completed, true)
    assert.deepEqual(visited, jobStageIds(), 'every stage must run, in declared order')
    assert.deepEqual(walked.stages, jobStageIds())
    assert.equal(walked.rows.length, jobStageIds().length, 'exactly one row per stage')

    const rows = await readJob(correlationId)
    assert.equal(rows.length, jobStageIds().length)
    assert.deepEqual(rows.map((row) => row.stage_id), jobStageIds())

    for (const [index, row] of rows.entries()) {
      const stage = jobStages()[index]
      assert.equal(row.status, 'completed', `${row.stage_id} must reach completed`)
      assert.equal(row.pipeline_id, JOB_RESOLUTION_PIPELINE_ID)
      assert.equal(row.correlation_id, correlationId)
      assert.equal(row.owner_agent_id, stage.owner, `${row.stage_id} must be owned by its declared owner`)
      assert.equal(row.attempt, 1, 'a clean walk is first-pass work')
      assert.ok(row.started_at, `${row.stage_id} must record when work began`)
      assert.ok(row.completed_at, `${row.stage_id} must record when it finished`)
      assert.deepEqual((row.result as any).stage, stage.id)
      assert.equal((row.result as any).owner, stage.owner)
      assert.equal(row.priority, 'high', 'priority is inherited from the job')
      if (index > 0) assert.equal(row.parent_task_id, rows[index - 1].id, 'each stage hands on to the next')
    }

    assert.equal(await frontierStage(correlationId), null, 'a finished job has no frontier')
  })

  it('refuses a stage that jumps ahead of the frontier', async () => {
    const correlationId = nextCorrelation()
    const { task: intake } = await openJob({ correlationId, title: 'jump attempt' })

    // A later stage row is created deliberately, as a caller trying to jump would have to.
    const jumped = await createTask({
      correlationId,
      pipelineId: JOB_RESOLUTION_PIPELINE_ID,
      stageId: 'release',
      title: 'Release to production (release)',
      instruction: 'skip the seven stages before this one',
    })

    await assert.rejects(
      () => advanceJob(jumped.id, { verdict: 'shipped' }),
      (err: any) => {
        assert.ok(err instanceof StageOrderError)
        assert.equal(err.code, 'stage_out_of_order')
        assert.match(err.message, /"intake" is unfinished/)
        return true
      }
    )

    const afterRefusal = await readJob(correlationId)
    assert.equal(afterRefusal.length, 2)
    assert.ok(afterRefusal.every((row) => row.status === 'queued'), 'a refused jump must not complete anything')
    assert.equal((await frontierStage(correlationId))!.stage.id, 'intake')

    // Even one stage in, release is still not reachable: the frontier moves, it does not disappear.
    const step = await advanceJob(intake.id, { verdict: 'intake done' })
    assert.equal(step.next!.stage.id, 'define_success')
    await assert.rejects(
      () => advanceJob(jumped.id, { verdict: 'shipped' }),
      (err: any) => err instanceof StageOrderError && err.code === 'stage_out_of_order' && /"define_success" is unfinished/.test(err.message)
    )
    assert.equal((await one(`SELECT status FROM agent_tasks WHERE id = $1`, [jumped.id]) as any).status, 'queued')
  })

  it('refuses a task outside the workflow, and a completed job', async () => {
    const correlationId = nextCorrelation()
    const { task } = await openJob({ correlationId, title: 'refusals' })

    await assert.rejects(
      () => advanceJob('tsk_does_not_exist', {}),
      (err: any) => err instanceof StageOrderError && err.code === 'task_not_found'
    )

    const stranger = await createTask({
      correlationId,
      pipelineId: 'feature',
      stageId: 'intake',
      title: 'not a job-resolution row',
      instruction: 'belongs to another pipeline',
    })
    await assert.rejects(
      () => advanceJob(stranger.id, {}),
      (err: any) => err instanceof StageOrderError && err.code === 'not_job_resolution'
    )

    const walked = await walkJob({ correlationId: nextCorrelation(), title: 'completed twice' }, () => ({ ok: true }))
    const last = walked.rows[walked.rows.length - 1]
    await assert.rejects(
      () => advanceJob(last.id, {}),
      (err: any) => err instanceof StageOrderError && err.code === 'job_complete'
    )

    assert.equal((await one(`SELECT status FROM agent_tasks WHERE id = $1`, [task.id]) as any).status, 'queued')
  })
})
