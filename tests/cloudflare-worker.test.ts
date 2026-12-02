import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

const { default: worker } = await import('../src/worker.js')

describe('Cloudflare Worker scheduled execution boundary', () => {
  it('never starts the job-resolution scheduler in production', async () => {
    let scheduledWorkStarted = false
    await worker.scheduled(
      { scheduledTime: Date.now(), cron: '*/5 * * * *' },
      { APP_ENV: 'production', THIRDEYE_RUNTIME: 'cloudflare-worker', PRODUCTION_DB: { connectionString: 'postgres://prod.example/db' } },
      { waitUntil: () => { scheduledWorkStarted = true } }
    )
    assert.equal(scheduledWorkStarted, false)
  })

  it('refuses to start staging dispatch without the staging Hyperdrive binding', async () => {
    let scheduledWorkStarted = false
    await worker.scheduled(
      { scheduledTime: Date.now(), cron: '*/5 * * * *' },
      { APP_ENV: 'staging', THIRDEYE_RUNTIME: 'cloudflare-worker' },
      { waitUntil: () => { scheduledWorkStarted = true } }
    )
    assert.equal(scheduledWorkStarted, false)
  })
})
