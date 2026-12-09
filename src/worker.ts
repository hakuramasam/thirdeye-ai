import app from './app.js'
import { configureWorkerDatabase } from './db/index.js'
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
    if (connectionString) {
      configureWorkerDatabase(connectionString)
    }

    const databaseProblems = validateDatabase({
      databaseUrl: connectionString,
      databaseUrlVar: 'STAGING_DB',
      isServerless: true,
      nodeEnv: env.nodeEnv,
    })
    configProblems.splice(0, configProblems.length, ...secretProblems, ...databaseProblems)

    return app.fetch(request)
  },
}
