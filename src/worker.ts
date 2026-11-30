/**
 * Cloudflare Workers entry point for the isolated ThirdeyeAI staging runtime.
 *
 * Runtime environment is copied into process.env before importing the existing Hono app,
 * because the current application configuration is evaluated at module load. Hyperdrive is
 * exposed to node-postgres through its connection string. No production binding is accepted.
 */
type HyperdriveBinding = { connectionString: string };

type WorkerEnv = Record<string, unknown> & {
  STAGING_DB: HyperdriveBinding;
  NODE_ENV?: string;
  SESSION_SECRET?: string;
  MASTER_KEY?: string;
  STAGING_API_ENABLED?: string;
  STAGING_SCHEMA_READY?: string;
};

let appPromise: Promise<{ default: { fetch: (request: Request) => Response | Promise<Response> } }> | null = null;
let poolPromise: Promise<any> | null = null;

function applyRuntimeEnvironment(bindings: WorkerEnv): void {
  process.env.NODE_ENV = 'production';
  process.env.THIRDEYE_WORKER_RUNTIME = 'true';
  process.env.DATABASE_URL = bindings.STAGING_DB.connectionString;

  for (const [key, value] of Object.entries(bindings)) {
    if (typeof value === 'string') process.env[key] = value;
  }
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

async function databaseProbe(connectionString: string): Promise<{ ok: boolean; ms: number }> {
  const started = Date.now();
  try {
    poolPromise ??= import('pg').then((module: any) => {
      const pg = module.default ?? module;
      return new pg.Pool({ connectionString, max: 2, connectionTimeoutMillis: 1500, idleTimeoutMillis: 10000 });
    });
    const pool = await poolPromise;
    await pool.query({ text: 'SELECT 1 AS ok', query_timeout: 2000 });
    return { ok: true, ms: Date.now() - started };
  } catch {
    return { ok: false, ms: Date.now() - started };
  }
}

const STAGING_READ_ONLY_ROUTES = new Set([
  '/api/models/public',
  '/api/partner/capabilities',
  '/api/.well-known/agent-card.json',
  '/.well-known/agent-card.json',
]);

export function isBlockedStagingAction(request: Request, pathname: string): boolean {
  const method = request.method.toUpperCase();
  if (method === 'OPTIONS') return false;
  return method !== 'GET' && method !== 'HEAD' || !STAGING_READ_ONLY_ROUTES.has(pathname);
}

export default {
  async fetch(request: Request, bindings: WorkerEnv): Promise<Response> {
    if (!bindings?.STAGING_DB?.connectionString) {
      return json({ ok: false, error: 'staging_database_binding_missing' }, 503);
    }

    applyRuntimeEnvironment(bindings);
    const url = new URL(request.url);

    if (url.pathname === '/api/livez') {
      return json({
        ok: true,
        environment: 'staging',
        agentExecution: false,
        paymentWrites: false,
        productionDatabaseWrites: false,
      });
    }

    if (url.pathname === '/api/healthz') {
      const [{ validateSecrets }, database] = await Promise.all([
        import('./lib/security.js'),
        databaseProbe(bindings.STAGING_DB.connectionString),
      ]);
      const problems = validateSecrets({
        nodeEnv: 'production',
        sessionSecret: bindings.SESSION_SECRET,
        masterKey: bindings.MASTER_KEY,
      });
      const schemaReady = bindings.STAGING_SCHEMA_READY === 'true';
      const ok = problems.length === 0 && database.ok && schemaReady;
      return json({
        ok,
        environment: 'staging',
        config: { ok: problems.length === 0, problems },
        database,
        schemaReady,
        apiEnabled: bindings.STAGING_API_ENABLED === 'true',
        agentExecution: false,
        paymentWrites: false,
        productionDatabaseWrites: false,
      }, ok ? 200 : 503);
    }

    if (!url.pathname.startsWith('/api/')) {
      return json({ service: 'thirdeye-ai', environment: 'staging', runtime: 'cloudflare-workers' });
    }

    if (bindings.STAGING_SCHEMA_READY !== 'true') {
      return json({ error: 'staging_schema_not_ready', message: 'API routes remain disabled until reviewed staging migrations are applied.' }, 503);
    }
    if (bindings.STAGING_API_ENABLED !== 'true') {
      return json({ error: 'staging_api_disabled' }, 503);
    }
    if (isBlockedStagingAction(request, url.pathname)) {
      return json({ error: 'staging_action_disabled', message: 'Agent execution and financial writes are disabled in this staging runtime.' }, 403);
    }

    const appModule = await (appPromise ??= import('./app.js'));
    return await appModule.default.fetch(request);
  },
};
