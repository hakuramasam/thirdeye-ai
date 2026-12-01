import app from './app.js'
import { dispatchQueuedJobs } from './agents/job-resolution.js'
import { withDatabaseUrl } from './lib/runtime-context.js'

type WorkerBindings = {
  APP_ENV?: string
  THIRDEYE_RUNTIME?: string
  STAGING_DB?: { connectionString: string }
  PRODUCTION_DB?: { connectionString: string }
  DATABASE_URL?: string
  SESSION_SECRET?: string
  MASTER_KEY?: string
  NODE_ENV?: string
}

type ScheduledController = { scheduledTime: number; cron: string }
type ExecutionContextLike = { waitUntil(promise: Promise<unknown>): void }

export default {
  async fetch(request: Request, env: WorkerBindings, ctx: ExecutionContextLike): Promise<Response> {
    return await app.fetch(request, env as any, ctx as any)
  },

  async scheduled(_controller: ScheduledController, env: WorkerBindings, ctx: ExecutionContextLike): Promise<void> {
    // The automated job-resolution runner is staging-only. Production has no scheduled
    // dispatch authority, even if a trigger is accidentally configured in the dashboard.
    if (env.APP_ENV !== 'staging' || env.THIRDEYE_RUNTIME !== 'cloudflare-worker' || !env.STAGING_DB?.connectionString) {
      console.warn('[thirdeye] scheduled job-resolution dispatch skipped: staging binding/environment required')
      return
    }
    const run = withDatabaseUrl(env.STAGING_DB.connectionString, async () => {
      const response = await app.fetch(
        new Request('https://internal.thirdeye-ai/api/livez'),
        env as any,
        ctx as any
      )
      if (!response.ok) throw new Error('staging Worker readiness check failed')
      const outcomes = await dispatchQueuedJobs(5)
      console.log('[thirdeye] staging job-resolution tick', JSON.stringify(outcomes))
    }, env as unknown as Record<string, unknown>)
    ctx.waitUntil(run)
  },
}
