import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * This test crosses an actual process boundary: process one leaves a durable job row with an
 * expired lease, then exits. Process two opens the same PGlite directory, rejects the stale token,
 * reclaims the task, and resumes the existing job through the real dispatcher.
 */
describe('dispatcher process restart and lease recovery', () => {
  it('recovers the persisted frontier after the dispatcher process exits', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'thirdeye-dispatcher-restart-'))
    const env = {
      ...process.env,
      NODE_ENV: 'test',
      DATABASE_URL: '',
      PREVIEW_DATABASE_URL: '',
      PGLITE_DIR: dataDir,
    }
    const run = (script: string) =>
      execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
        cwd: process.cwd(),
        env,
        encoding: 'utf8',
        timeout: 120_000,
      }).trim()

    try {
      const first = run(`
        import { randomUUID } from 'node:crypto'
        import { migrate, query, closeDatabase } from './src/db/index.ts'
        import { jobStages, openJob, JOB_RESOLUTION_PIPELINE_ID } from './src/agents/job-resolution.ts'
        import { claimTask } from './src/agents/tasks.ts'
        await migrate()
        const userId = 'restart-test-user'
        const wallet = '0x' + '7'.repeat(40)
        await query("INSERT INTO users (id, wallet, role) VALUES ($1,$2,'user') ON CONFLICT (id) DO NOTHING", [userId, wallet])
        for (const owner of [...new Set(jobStages().map((stage) => stage.owner))]) {
          await query(
            "INSERT INTO agents (id, user_id, name, system_prompt, model, can_delegate, repo_access, budget_usd_micros, max_steps, status) VALUES ($1,$2,$3,'execute only the assigned stage','stub-model',false,'none',100000,2,'active') ON CONFLICT (id) DO NOTHING",
            [owner, userId, owner]
          )
        }
        const correlationId = 'restart-' + randomUUID()
        const opened = await openJob({ correlationId, title: 'process restart recovery' })
        if (opened.task.pipeline_id !== JOB_RESOLUTION_PIPELINE_ID) throw new Error('unexpected pipeline')
        const claimed = await claimTask(opened.task.id, jobStages()[0].owner)
        if (!claimed?.lease_token) throw new Error('initial process failed to claim the frontier')
        await query('UPDATE agent_tasks SET lease_expires_at = NULL WHERE id = $1', [claimed.id])
        await closeDatabase()
        process.stdout.write(JSON.stringify({
          correlationId,
          taskId: claimed.id,
          ownerId: jobStages()[0].owner,
          leaseToken: claimed.lease_token,
          userId,
        }))
      `)
      const persisted = JSON.parse(first)

      const second = run(`
        import { migrate, one, closeDatabase } from './src/db/index.ts'
        import { completeTask } from './src/agents/tasks.ts'
        import { dispatchJob, readJob, jobStageIds } from './src/agents/job-resolution.ts'
        await migrate()
        const input = ${JSON.stringify(persisted)}
        let staleRejected = false
        try {
          await completeTask(input.taskId, input.ownerId, { stale: true }, input.leaseToken, [])
        } catch (error) {
          staleRejected = error?.code === 'not_in_progress'
        }
        if (!staleRejected) throw new Error('the expired worker lease was not fenced')
        const user = await one('SELECT * FROM users WHERE id = $1', [input.userId])
        const result = await dispatchJob(
          { correlationId: input.correlationId, title: 'process restart recovery' },
          user,
          { llm: { call: async () => ({ content: 'recovered stage evidence', prompt_tokens: 1, completion_tokens: 1 }) }, allowWrite: false }
        )
        const rows = await readJob(input.correlationId)
        if (result.completed !== false) throw new Error('dispatcher crossed the owner-gated release stage')
        if (rows.length !== 8) throw new Error('dispatcher did not resume the same persisted job')
        if (rows[0].status !== 'completed' || rows[0].claim_generation < 2 || rows[0].attempt !== 2) {
          throw new Error('expired frontier was not reclaimed and re-claimed after restart')
        }
        if (rows[7].stage_id !== 'release' || rows[7].status !== 'queued') {
          throw new Error('release gate was not preserved')
        }
        if (rows.length !== jobStageIds().length - 1) throw new Error('unexpected persisted stage count')
        await closeDatabase()
        process.stdout.write(JSON.stringify({
          staleRejected,
          rows: rows.length,
          firstGeneration: rows[0].claim_generation,
          releaseStatus: rows[7].status,
        }))
      `)
      assert.deepEqual(JSON.parse(second), {
        staleRejected: true,
        rows: 8,
        firstGeneration: 2,
        releaseStatus: 'queued',
      })
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })
})
