import app from './app.js'
import { configureWorkerDatabase, runWithWorkerDatabaseClient } from './db/index.js'
import { configProblems, secretProblems, env } from './lib/env.js'
import { validateDatabase } from './lib/security.js'

type WorkerBindings = {
  STAGING_DB?: { connectionString?: string }
}

/**
 * Cloudflare Worker entrypoint.
 *
 * Hyperdrive bindings are provided as fetch() environment bindings, not process.env values.
 * Configure the shared database adapter before handing a request to Hono, and replace only the
 * DATABASE_URL validation entry with validation for the actual STAGING_DB binding.
 */
export default {
  async fetch(request: Request, bindings: WorkerBindings): Promise<Response> {
    const connectionString = bindings?.STAGING_DB?.connectionString ?? ''
    const databaseProblems = validateDatabase({
      databaseUrl: connectionString,
      databaseUrlVar: 'STAGING_DB',
      isServerless: true,
      nodeEnv: env.nodeEnv,
    })

    // Validate first so malformed bindings produce the same safe 503 diagnostic as a missing
    // binding. Never let a connection string or driver exception escape through a public 500.
    if (databaseProblems.length === 0) {
      try {
        configureWorkerDatabase(connectionString)
      } catch {
        databaseProblems.push({ name: 'STAGING_DB', problem: 'could not configure the Hyperdrive database binding' })
      }
    }
    configProblems.splice(0, configProblems.length, ...secretProblems, ...databaseProblems)

    // Liveness must remain independent of database reachability. All other requests share one
    // lazily connected pg.Client for the lifetime of this Worker invocation.
    const path = new URL(request.url).pathname
    if (configProblems.length === 0 && path !== '/api/livez') {
      return runWithWorkerDatabaseClient(async () => await app.fetch(request))
    }
    return app.fetch(request)
  },
}
