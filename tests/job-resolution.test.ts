process.env.PGLITE_DIR = 'memory://'

import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'

const { migrate, query, one } = await import('../src/db/index.js')
const { createTask, claimTask } = await import('../src/agents/tasks.js')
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
 * Every row carries a run-scoped correlation prefix. Artifact fixture agents/users are tracked and
 * removed in teardown; PGlite uses an isolated memory:// database for each test process.
 */
describe('PH2-005 job resolution queue', () => {
  const runId = randomUUID()
  const correlationPrefix = `corr_jobres_${runId}_`
  let jobSeq = 0
  const createdArtifactAgentIds: string[] = []
  const createdArtifactUserIds: string[] = []

  function nextCorrelation(): string {
    jobSeq += 1
    return `${correlationPrefix}${jobSeq}`
  }

  async function seedArtifact(taskId: string, ownerId: string, correlationId: string, stageId: string): Promise<string> {
    let agent = await one(`SELECT user_id FROM agents WHERE id = $1`, [ownerId]) as any
    if (!agent) {
      const userId = randomUUID()
      const wallet = `0x${randomUUID().replace(/-/g, '').slice(0, 40)}`
      await query(`INSERT INTO users (id, wallet, role) VALUES ($1,$2,'user')`, [userId, wallet])
      const insertedAgent = await query(
        `INSERT INTO agents (id, user_id, name, system_prompt, model, can_delegate, repo_access, budget_usd_micros, max_steps, status)
         VALUES ($1,$2,$3,'test owner','thirdeye-mock',false,'none',100000,2,'active')
         ON CONFLICT (id) DO NOTHING RETURNING id`,
        [ownerId, userId, ownerId]
      )
      if (insertedAgent.rows.length) {
        createdArtifactAgentIds.push(ownerId)
        createdArtifactUserIds.push(userId)
        agent = { user_id: userId }
      } else {
        await query(`DELETE FROM users WHERE id = $1`, [userId])
        agent = await one(`SELECT user_id FROM agents WHERE id = $1`, [ownerId])
      }
    }
    const id = `art_${randomUUID().replace(/-/g, '').slice(0, 20)}`
    const content = `durable artifact for ${taskId}`
    await query(
      `INSERT INTO agent_artifacts
         (id, user_id, correlation_id, task_id, pipeline_id, stage_id, kind, title, content, content_sha256, bytes, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,'report','test artifact',$7,$8,$9,$10)`,
      [id, agent.user_id, correlationId, taskId, JOB_RESOLUTION_PIPELINE_ID, stageId, content, createHash('sha256').update(content).digest('hex'), Buffer.byteLength(content), ownerId]
    )
    return id
  }

  before(async () => {
    await migrate()
  })

  after(async () => {
    await query(`DELETE FROM agent_artifacts WHERE correlation_id LIKE $1`, [`${correlationPrefix}%`])
    await query(`DELETE FROM agent_tasks WHERE correlation_id LIKE $1`, [`${correlationPrefix}%`])
    for (const id of createdArtifactAgentIds) await query(`DELETE FROM agents WHERE id = $1`, [id])
    for (const id of createdArtifactUserIds) await query(`DELETE FROM users WHERE id = $1`, [id])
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
    for (const owner of owners) {
      await query(
        `INSERT INTO agents (id, user_id, name, system_prompt, model, can_delegate, repo_access, budget_usd_micros, max_steps, status)
         VALUES ($1,$2,$3,'execute only the assigned stage','stub-model',false,'none',100000,2,'active')`,
        [owner, userId, owner]
      )
    }

    const llm = {
      call: async () => ({ content: 'stage evidence: verified by runner', prompt_tokens: 1, completion_tokens: 1 }),
    }
    const result = await dispatchJob(
      { correlationId, title: 'integration lifecycle smoke test' },
      user,
      { llm, allowWrite: false }
    )

    assert.equal(result.completed, false, 'production release must remain owner-gated')
    assert.deepEqual(result.stages, jobStageIds().slice(0, 8), 'runner should execute through release readiness and expose the queued release gate')
    const persisted = await readJob(correlationId)
    assert.equal(persisted.length, 8, 'the next release task should be durably queued')
    for (const row of persisted.slice(0, 7)) {
      assert.equal(row.status, 'completed', `${row.stage_id} must complete through the runner`)
      assert.ok(row.owner_agent_id, `${row.stage_id} must retain its claimed agent id`)
      const artifacts = await query(
        `SELECT id, task_id, stage_id, pipeline_id FROM agent_artifacts WHERE user_id = $1 AND task_id = $2`,
        [userId, row.id]
      )
      assert.equal(artifacts.rowCount, 1, `${row.stage_id} must persist one addressable runner artifact`)
      assert.equal(artifacts.rows[0].stage_id, row.stage_id)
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
    await query(`DELETE FROM agents WHERE user_id = $1`, [userId])
    await query(`DELETE FROM users WHERE id = $1`, [userId])
  })


  it('does not advance a stage when its required artifact cannot be persisted', async () => {
    const correlationId = nextCorrelation()
    const userId = randomUUID()
    const wallet = `0x${'8'.repeat(40)}`
    const user = { id: userId, wallet, role: 'user', created_at: new Date().toISOString() } as any
    const owner = getJobStage('intake')!.owner
    await query(`INSERT INTO users (id, wallet, role) VALUES ($1,$2,'user')`, [userId, wallet])
    await query(
      `INSERT INTO agents (id, user_id, name, system_prompt, model, can_delegate, repo_access, budget_usd_micros, max_steps, status)
       VALUES ($1,$2,$3,'execute only intake','stub-model',false,'none',100000,2,'active')`,
      [owner, userId, owner]
    )
    const llm = {
      call: async () => ({ content: 'x'.repeat(200_001), prompt_tokens: 1, completion_tokens: 1 }),
    }
    const result = await dispatchJob({ correlationId, title: 'artifact durability regression' }, user, { llm })
    assert.equal(result.completed, false)
    const rows = await readJob(correlationId)
    assert.equal(rows.length, 1, 'successor stage must not be created after artifact failure')
    assert.equal(rows[0].status, 'failed')
    assert.match(String(rows[0].error), /artifact_persistence_failed/)
    await query(`DELETE FROM agent_runs WHERE user_id = $1`, [userId])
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
    assert.equal(advanceJob.length, 4, 'advanceJob requires task id, output, owner, and per-claim fencing token; no target-stage argument exists')

    assert.throws(
      () => nextStageId('not_a_stage'),
      (err: any) => err instanceof StageOrderError && err.code === 'stage_unknown'
    )
    assert.equal(getJobStage(null), null)
  })

  it('refuses stage completion unless the runner artifact is persisted and bound', async () => {
    const correlationId = nextCorrelation()
    const { task } = await openJob({ correlationId, title: 'artifact required' })
    const owner = getJobStage('intake')!.owner
    const claim = await claimTask(task.id, owner)
    await assert.rejects(
      () => advanceJob(task.id, { output: 'not durable' }, owner, claim?.claim_token ?? undefined),
      (err: any) => err instanceof StageOrderError && err.code === 'owner_unavailable' && /no persisted artifact/.test(err.message)
    )
    const unchanged = await one(`SELECT status FROM agent_tasks WHERE id = $1`, [task.id]) as any
    assert.equal(unchanged.status, 'in_progress')
  })

  it('requires the exact claimed workflow owner to advance a stage', async () => {
    const correlationId = nextCorrelation()
    const { task } = await openJob({ correlationId, title: 'owner enforcement' })
    const expectedOwner = getJobStage('intake')!.owner
    const claim = await claimTask(task.id, expectedOwner)
    const artifactId = await seedArtifact(task.id, expectedOwner, correlationId, 'intake')
    await assert.rejects(
      () => advanceJob(task.id, { verdict: 'forged' }, 'agent_not_the_owner', claim?.claim_token ?? undefined),
      (err: any) => err instanceof StageOrderError && err.code === 'owner_unavailable'
    )
    const unchanged = await one(`SELECT status, owner_agent_id FROM agent_tasks WHERE id = $1`, [task.id]) as any
    assert.equal(unchanged.status, 'in_progress')
    assert.equal(unchanged.owner_agent_id, expectedOwner)
    const completed = await advanceJob(task.id, { artifact: { id: artifactId }, verdict: 'real owner' }, expectedOwner, claim?.claim_token ?? undefined)
    assert.equal(completed.completed.status, 'completed')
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
      () => advanceJob(jumped.id, { verdict: 'shipped' }, getJobStage('release')!.owner),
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
    const intakeOwner = getJobStage('intake')!.owner
    const intakeClaim = await claimTask(intake.id, intakeOwner)
    const artifactId = await seedArtifact(intake.id, intakeOwner, correlationId, 'intake')
    const step = await advanceJob(intake.id, { artifact: { id: artifactId }, verdict: 'intake done' }, intakeOwner, intakeClaim?.claim_token ?? undefined)
    assert.equal(step.next!.stage.id, 'define_success')
    await assert.rejects(
      () => advanceJob(jumped.id, { verdict: 'shipped' }, getJobStage('release')!.owner),
      (err: any) => err instanceof StageOrderError && err.code === 'stage_out_of_order' && /"define_success" is unfinished/.test(err.message)
    )
    assert.equal((await one(`SELECT status FROM agent_tasks WHERE id = $1`, [jumped.id]) as any).status, 'queued')
  })

  it('refuses a task outside the workflow, and a completed job', async () => {
    const correlationId = nextCorrelation()
    const { task } = await openJob({ correlationId, title: 'refusals' })

    await assert.rejects(
      () => advanceJob('tsk_does_not_exist', {}, getJobStage('intake')!.owner),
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
      () => advanceJob(stranger.id, {}, getJobStage('intake')!.owner),
      (err: any) => err instanceof StageOrderError && err.code === 'not_job_resolution'
    )

    const completedCorrelation = nextCorrelation()
    let last: any = null
    for (const stage of jobStages()) {
      last = await createTask({
        correlationId: completedCorrelation,
        pipelineId: JOB_RESOLUTION_PIPELINE_ID,
        stageId: stage.id,
        title: stage.title,
        instruction: 'completed fixture',
      })
      await query(
        `UPDATE agent_tasks SET status = 'completed', owner_agent_id = $2, completed_at = now() WHERE id = $1`,
        [last.id, stage.owner]
      )
    }
    await assert.rejects(
      () => advanceJob(last.id, {}, getJobStage('accept_close')!.owner),
      (err: any) => err instanceof StageOrderError && err.code === 'job_complete'
    )

    assert.equal((await one(`SELECT status FROM agent_tasks WHERE id = $1`, [task.id]) as any).status, 'queued')
  })
})
