import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'

describe('Cloudflare Hyperdrive Worker entrypoint', () => {
  it('uses STAGING_DB before Hono handles requests and refuses a missing binding', () => {
    const script = `
      import worker from './src/worker.ts'
      import { assertStagingDatabaseName, runWithWorkerDatabaseClient, hasWorkerDatabaseClientContext } from './src/db/index.ts'
      assertStagingDatabaseName('thirdeye_staging')
      let wrongDatabaseRejected = false
      try { assertStagingDatabaseName('production') } catch { wrongDatabaseRejected = true }
      if (!wrongDatabaseRejected) throw new Error('Worker accepted a non-staging database identity')
      const live = await worker.fetch(
        new Request('https://staging.example/api/livez'),
        { STAGING_DB: { connectionString: 'postgres://worker:secret@hyperdrive.invalid:5432/thirdeye_staging' } }
      )
      const liveBody = await live.json()
      if (liveBody.mode !== 'postgres') throw new Error('Worker did not select the Hyperdrive PostgreSQL adapter')
      const contextObserved = await runWithWorkerDatabaseClient(async () => {
        await Promise.resolve()
        return hasWorkerDatabaseClientContext()
      })
      if (!contextObserved) throw new Error('Hyperdrive request context did not survive an async boundary')

      // Integration probe on a database-backed route: /api/healthz goes through probe() -> query(),
      // which only reaches the driver when worker.fetch installed the request-scoped context.
      // A DNS failure inside that context classifies as 'unreachable'; a missing context throws
      // 'Worker database operation occurred outside its request context', classified as 'error'.
      const dbBacked = await worker.fetch(
        new Request('https://staging.example/api/healthz'),
        { STAGING_DB: { connectionString: 'postgres://worker:secret@hyperdrive.invalid:5432/thirdeye_staging' } }
      )
      const dbBackedBody = await dbBacked.json()
      if (dbBackedBody.database?.error !== 'unreachable') {
        throw new Error('A database-backed request did not run inside the request-scoped Hyperdrive client context (error class: ' + dbBackedBody.database?.error + ')')
      }

      const malformed = await worker.fetch(
        new Request('https://staging.example/api/agents'),
        { STAGING_DB: { connectionString: 'not-a-postgres-url' } }
      )
      const malformedBody = await malformed.json()
      if (malformed.status !== 503 || !malformedBody.error?.problems?.some((problem) => problem.name === 'STAGING_DB')) {
        throw new Error('Malformed STAGING_DB did not produce a safe configuration refusal')
      }

      const blocked = await worker.fetch(
        new Request('https://staging.example/api/agents'),
        {}
      )
      const blockedBody = await blocked.json()
      if (blocked.status !== 503) throw new Error('Worker did not fail closed without STAGING_DB')
      if (!blockedBody.error?.problems?.some((problem) => problem.name === 'STAGING_DB')) {
        throw new Error('Missing binding refusal did not identify STAGING_DB')
      }
      process.stdout.write(JSON.stringify({
        mode: liveBody.mode,
        dbBackedErrorClass: dbBackedBody.database?.error,
        malformedBindingStatus: malformed.status,
        missingBindingStatus: blocked.status,
      }))
    `
    const output = execFileSync(
      process.execPath,
      ['--import', 'tsx', '--input-type=module', '-e', script],
      {
        cwd: process.cwd(),
        encoding: 'utf8',
        env: { ...process.env, NODE_ENV: 'test', DATABASE_URL: '', PREVIEW_DATABASE_URL: '', PGLITE_DIR: 'memory://' },
      }
    )
    assert.deepEqual(JSON.parse(output.trim().split('\n').at(-1)!), { mode: 'postgres', dbBackedErrorClass: 'unreachable', malformedBindingStatus: 503, missingBindingStatus: 503 })
  })
})
