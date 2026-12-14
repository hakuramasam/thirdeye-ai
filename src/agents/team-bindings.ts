/**
 * Database-backed bindings between the canonical twelve-unit team charter and runtime identities.
 *
 * The charter (team/organization.json) defines roles and mandates. This module binds each role to
 * one runtime agent and one API key owned by the same account. No role is inferred from a display
 * name, slug, prompt, or caller-supplied agent id.
 *
 * This is an authorization foundation only. It does not expose an HTTP or MCP transport.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import organization from '../../team/organization.json' with { type: 'json' }
import { one, query, tx } from '../db/index.js'

type TeamUnit = (typeof organization.units)[number]
export type TeamAgentRoleId = TeamUnit['id']

export type TeamAgentBinding = {
  team_agent_id: TeamAgentRoleId
  role_key: string
  display_name: string
  mandate: string
  owner_user_id: string
  runtime_agent_id: string
  api_key_id: string
  status: 'active' | 'revoked'
  independent_verification: boolean
  dispatches: boolean
}

export class TeamBindingError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'TeamBindingError'
    this.code = code
  }
}

const units = organization.units as TeamUnit[]

/** Additive, repeatable migration. Existing unbound tasks remain inaccessible to team credentials. */
export async function initializeTeamAgentBindings(): Promise<void> {
  const statements = [
    `CREATE TABLE IF NOT EXISTS team_agent_roles (
       id text PRIMARY KEY,
       role_key text NOT NULL UNIQUE,
       display_name text NOT NULL,
       mandate text NOT NULL,
       independent_verification boolean NOT NULL DEFAULT false,
       dispatches boolean NOT NULL DEFAULT false,
       charter_version integer NOT NULL DEFAULT 1,
       updated_at timestamptz NOT NULL DEFAULT now()
     )`,
    `CREATE TABLE IF NOT EXISTS team_agent_bindings (
       team_agent_id text PRIMARY KEY REFERENCES team_agent_roles(id),
       owner_user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
       runtime_agent_id text NOT NULL UNIQUE REFERENCES agents(id) ON DELETE CASCADE,
       api_key_id text NOT NULL UNIQUE REFERENCES api_keys(id) ON DELETE CASCADE,
       status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked')),
       created_at timestamptz NOT NULL DEFAULT now(),
       updated_at timestamptz NOT NULL DEFAULT now()
     )`,
    `CREATE TABLE IF NOT EXISTS team_agent_binding_events (
       id text PRIMARY KEY,
       team_agent_id text NOT NULL,
       actor_team_agent_id text,
       owner_user_id text NOT NULL,
       api_key_id text,
       task_id text,
       action text NOT NULL,
       outcome text NOT NULL CHECK (outcome IN ('allowed','denied')),
       metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
       created_at timestamptz NOT NULL DEFAULT now()
     )`,
    `CREATE OR REPLACE FUNCTION team_agent_binding_events_append_only() RETURNS trigger AS $$
       BEGIN RAISE EXCEPTION 'team_agent_binding_events is append-only'; END;
     $$ LANGUAGE plpgsql`,
    `DROP TRIGGER IF EXISTS team_agent_binding_events_no_rewrite ON team_agent_binding_events`,
    `CREATE TRIGGER team_agent_binding_events_no_rewrite
       BEFORE UPDATE OR DELETE ON team_agent_binding_events
       FOR EACH ROW EXECUTE FUNCTION team_agent_binding_events_append_only()`,
    `ALTER TABLE agent_tasks ADD COLUMN IF NOT EXISTS user_id text REFERENCES users(id) ON DELETE CASCADE`,
    `ALTER TABLE agent_tasks ADD COLUMN IF NOT EXISTS owner_team_agent_id text REFERENCES team_agent_roles(id)`,
    `ALTER TABLE agent_tasks ADD COLUMN IF NOT EXISTS lease_token text`,
    `ALTER TABLE agent_tasks ADD COLUMN IF NOT EXISTS lease_expires_at timestamptz`,
    `ALTER TABLE agent_tasks ADD COLUMN IF NOT EXISTS claim_generation integer NOT NULL DEFAULT 0`,
    `CREATE INDEX IF NOT EXISTS idx_team_bindings_owner ON team_agent_bindings(owner_user_id, status)`,
    `CREATE INDEX IF NOT EXISTS idx_team_binding_events_task ON team_agent_binding_events(task_id, created_at)`,
  ]
  for (const statement of statements) await query(statement)

  // The source of truth is the committed organization chart. Never synthesize extra roles here.
  for (const unit of units) {
    await query(
      `INSERT INTO team_agent_roles
         (id, role_key, display_name, mandate, independent_verification, dispatches, charter_version)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (id) DO UPDATE SET
         role_key = EXCLUDED.role_key,
         display_name = EXCLUDED.display_name,
         mandate = EXCLUDED.mandate,
         independent_verification = EXCLUDED.independent_verification,
         dispatches = EXCLUDED.dispatches,
         charter_version = EXCLUDED.charter_version,
         updated_at = now()`,
      [unit.id, unit.id.replace(/^tdt_/, ''), unit.name, unit.mandate,
        Boolean((unit as any).independent_verification), Boolean((unit as any).dispatches), organization.version]
    )
  }
}

async function recordBindingEvent(input: {
  teamAgentId: string
  actorTeamAgentId?: string | null
  ownerUserId: string
  apiKeyId?: string | null
  taskId?: string | null
  action: string
  outcome: 'allowed' | 'denied'
  metadata?: Record<string, unknown>
}, q: (sql: string, params?: any[]) => Promise<any> = query): Promise<void> {
  await q(
    `INSERT INTO team_agent_binding_events
       (id, team_agent_id, actor_team_agent_id, owner_user_id, api_key_id, task_id, action, outcome, metadata)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb)`,
    [`tbe_${randomUUID().replace(/-/g, '')}`, input.teamAgentId, input.actorTeamAgentId ?? null,
      input.ownerUserId, input.apiKeyId ?? null, input.taskId ?? null, input.action, input.outcome,
      JSON.stringify(input.metadata ?? {})]
  )
}

/** Bind one charter role to a runtime agent and a dedicated, live API key. */
export async function bindTeamAgentRole(input: {
  teamAgentId: TeamAgentRoleId
  ownerUserId: string
  runtimeAgentId: string
  apiKeyId: string
}): Promise<TeamAgentBinding> {
  const role = await one('SELECT id FROM team_agent_roles WHERE id = $1', [input.teamAgentId])
  if (!role) throw new TeamBindingError('unknown_team_role', 'The role is not present in team/organization.json.')
  const principals = await one(
    `SELECT a.id AS runtime_agent_id, a.user_id AS agent_user_id, a.status AS agent_status,
            k.id AS api_key_id, k.user_id AS key_user_id, k.revoked_at, k.scope
       FROM agents a CROSS JOIN api_keys k
      WHERE a.id = $1 AND k.id = $2`,
    [input.runtimeAgentId, input.apiKeyId]
  )
  if (!principals || principals.agent_user_id !== input.ownerUserId || principals.key_user_id !== input.ownerUserId) {
    throw new TeamBindingError('principal_owner_mismatch', 'The runtime agent and API key must both belong to the supplied owner account.')
  }
  if (principals.agent_status !== 'active' || principals.revoked_at || principals.scope !== 'api') {
    throw new TeamBindingError('inactive_principal', 'Only an active runtime agent and a non-revoked API-scope key may be bound.')
  }
  const existing = await one(
    'SELECT * FROM team_agent_bindings WHERE team_agent_id = $1 OR runtime_agent_id = $2 OR api_key_id = $3',
    [input.teamAgentId, input.runtimeAgentId, input.apiKeyId]
  )
  if (existing) {
    if (existing.team_agent_id === input.teamAgentId &&
        existing.runtime_agent_id === input.runtimeAgentId &&
        existing.api_key_id === input.apiKeyId &&
        existing.owner_user_id === input.ownerUserId &&
        existing.status === 'active') return existing as TeamAgentBinding
    if (existing.team_agent_id !== input.teamAgentId || existing.owner_user_id !== input.ownerUserId || existing.status !== 'revoked') {
      throw new TeamBindingError('binding_conflict', 'A role, runtime agent, or API key is already bound. Revoke the existing role binding explicitly before replacing it.')
    }
    await tx(async (q) => {
      await q(
        `UPDATE team_agent_bindings SET runtime_agent_id = $2, api_key_id = $3,
                status = 'active', updated_at = now()
          WHERE team_agent_id = $1 AND owner_user_id = $4 AND status = 'revoked'`,
        [input.teamAgentId, input.runtimeAgentId, input.apiKeyId, input.ownerUserId]
      )
      await recordBindingEvent({
        teamAgentId: input.teamAgentId, ownerUserId: input.ownerUserId, apiKeyId: input.apiKeyId,
        action: 'role.rebind', outcome: 'allowed',
      }, q)
    })
    return (await resolveTeamAgentBinding(input.apiKeyId))!
  }
  await tx(async (q) => {
    await q(
      `INSERT INTO team_agent_bindings (team_agent_id, owner_user_id, runtime_agent_id, api_key_id)
       VALUES ($1,$2,$3,$4)`,
      [input.teamAgentId, input.ownerUserId, input.runtimeAgentId, input.apiKeyId]
    )
    await recordBindingEvent({
      teamAgentId: input.teamAgentId, ownerUserId: input.ownerUserId, apiKeyId: input.apiKeyId,
      action: 'role.bind', outcome: 'allowed',
    }, q)
  })
  return (await resolveTeamAgentBinding(input.apiKeyId))!
}

/** Resolve a presented key id to its one canonical team role; revoked or mismatched rows fail closed. */
export async function resolveTeamAgentBinding(apiKeyId: string): Promise<TeamAgentBinding | null> {
  return await one(
    `SELECT r.id AS team_agent_id, r.role_key, r.display_name, r.mandate,
            b.owner_user_id, b.runtime_agent_id, b.api_key_id, b.status,
            r.independent_verification, r.dispatches
       FROM team_agent_bindings b
       JOIN team_agent_roles r ON r.id = b.team_agent_id
       JOIN api_keys k ON k.id = b.api_key_id
       JOIN agents a ON a.id = b.runtime_agent_id
      WHERE b.api_key_id = $1 AND b.status = 'active'
        AND k.revoked_at IS NULL AND k.scope = 'api'
        AND k.user_id = b.owner_user_id AND a.user_id = b.owner_user_id
        AND a.status = 'active'`,
    [apiKeyId]
  ) as TeamAgentBinding | null
}

/** Resolve a canonical role for one owner account without accepting caller-supplied runtime ids. */
export async function resolveTeamAgentBindingForRole(
  teamAgentId: TeamAgentRoleId,
  ownerUserId: string
): Promise<TeamAgentBinding | null> {
  return await one(
    `SELECT r.id AS team_agent_id, r.role_key, r.display_name, r.mandate,
            b.owner_user_id, b.runtime_agent_id, b.api_key_id, b.status,
            r.independent_verification, r.dispatches
       FROM team_agent_bindings b
       JOIN team_agent_roles r ON r.id = b.team_agent_id
       JOIN api_keys k ON k.id = b.api_key_id
       JOIN agents a ON a.id = b.runtime_agent_id
      WHERE b.team_agent_id = $1 AND b.owner_user_id = $2 AND b.status = 'active'
        AND k.revoked_at IS NULL AND k.scope = 'api' AND k.user_id = $2
        AND a.user_id = $2 AND a.status = 'active'`,
    [teamAgentId, ownerUserId]
  ) as TeamAgentBinding | null
}

/** HERMES alone assigns a queued/blocked task to another already-bound team role. */
export async function assignTaskToTeamRole(
  actorApiKeyId: string,
  taskId: string,
  targetTeamAgentId: TeamAgentRoleId
): Promise<boolean> {
  const actor = await resolveTeamAgentBinding(actorApiKeyId)
  if (!actor || actor.team_agent_id !== 'tdt_hermes' || !actor.dispatches) {
    throw new TeamBindingError('dispatch_forbidden', 'Only the active HERMES binding may assign team tasks.')
  }
  const target = await one(
    `SELECT b.team_agent_id, b.owner_user_id, b.runtime_agent_id, b.api_key_id
       FROM team_agent_bindings b
       JOIN api_keys k ON k.id = b.api_key_id
       JOIN agents a ON a.id = b.runtime_agent_id
      WHERE b.team_agent_id = $1 AND b.owner_user_id = $2 AND b.status = 'active'
        AND k.revoked_at IS NULL AND k.scope = 'api' AND k.user_id = $2
        AND a.user_id = $2 AND a.status = 'active'`,
    [targetTeamAgentId, actor.owner_user_id]
  )
  if (!target) throw new TeamBindingError('target_unbound', 'The target role has no active binding in the HERMES owner account.')
  return await tx(async (q) => {
    const updated = await q(
      `UPDATE agent_tasks SET user_id = $3, owner_team_agent_id = $2, updated_at = now()
        WHERE id = $1 AND status IN ('queued','blocked')
          AND owner_agent_id IS NULL AND (user_id IS NULL OR user_id = $3)
          AND (owner_team_agent_id IS NULL OR owner_team_agent_id = $2)
          AND EXISTS (
            SELECT 1 FROM team_agent_bindings b
            JOIN api_keys k ON k.id = b.api_key_id
            JOIN agents a ON a.id = b.runtime_agent_id
            WHERE b.team_agent_id = $2 AND b.owner_user_id = $3
              AND b.api_key_id = $4 AND b.status = 'active'
              AND k.revoked_at IS NULL AND k.scope = 'api' AND k.user_id = $3
              AND a.user_id = $3 AND a.status = 'active'
          )
          AND EXISTS (
            SELECT 1 FROM team_agent_bindings b
            JOIN api_keys k ON k.id = b.api_key_id
            JOIN agents a ON a.id = b.runtime_agent_id
            WHERE b.team_agent_id = 'tdt_hermes' AND b.owner_user_id = $3
              AND b.api_key_id = $5 AND b.status = 'active'
              AND k.revoked_at IS NULL AND k.scope = 'api' AND k.user_id = $3
              AND a.user_id = $3 AND a.status = 'active'
          )
        RETURNING id`,
      [taskId, targetTeamAgentId, actor.owner_user_id, target.api_key_id, actorApiKeyId]
    )
    if (!updated.rows[0]) {
      await recordBindingEvent({
        teamAgentId: targetTeamAgentId, actorTeamAgentId: actor.team_agent_id,
        ownerUserId: actor.owner_user_id, apiKeyId: actorApiKeyId, taskId,
        action: 'task.assign', outcome: 'denied',
      }, q)
      return false
    }
    await recordBindingEvent({
      teamAgentId: targetTeamAgentId, actorTeamAgentId: actor.team_agent_id,
      ownerUserId: actor.owner_user_id, apiKeyId: actorApiKeyId, taskId,
      action: 'task.assign', outcome: 'allowed',
    }, q)
    return true
  })
}

/** Read a task only when the authenticated role is its canonical assignee. */
export async function readTeamTask(apiKeyId: string, taskId: string): Promise<any | null> {
  const binding = await resolveTeamAgentBinding(apiKeyId)
  if (!binding) throw new TeamBindingError('binding_inactive', 'No active team role is bound to this API key.')
  const task = await one(
    `SELECT t.* FROM agent_tasks t
       JOIN team_agent_bindings b ON b.team_agent_id = t.owner_team_agent_id
       JOIN api_keys k ON k.id = b.api_key_id
       JOIN agents a ON a.id = b.runtime_agent_id
      WHERE t.id = $1 AND t.user_id = $2 AND t.owner_team_agent_id = $3
        AND b.owner_user_id = $2 AND b.api_key_id = $4 AND b.status = 'active'
        AND k.revoked_at IS NULL AND k.scope = 'api' AND k.user_id = $2
        AND a.user_id = $2 AND a.status = 'active'`,
    [taskId, binding.owner_user_id, binding.team_agent_id, apiKeyId]
  )
  await recordBindingEvent({
    teamAgentId: binding.team_agent_id, ownerUserId: binding.owner_user_id,
    apiKeyId, taskId, action: 'task.read', outcome: task ? 'allowed' : 'denied',
  })
  if (!task) return null
  const { lease_token: _leaseToken, ...safeTask } = task
  return safeTask
}

/** A team credential can claim only tasks explicitly assigned to its canonical role. */
export async function claimTeamTask(apiKeyId: string, taskId: string): Promise<any | null> {
  const binding = await resolveTeamAgentBinding(apiKeyId)
  if (!binding) throw new TeamBindingError('binding_inactive', 'No active team role is bound to this API key.')
  return await tx(async (q) => {
    const leaseToken = randomBytes(32).toString('hex')
    const result = await q(
      `UPDATE agent_tasks SET status = 'in_progress', owner_agent_id = $3,
              lease_token = $6, lease_expires_at = now() + interval '5 minutes',
              claim_generation = claim_generation + 1,
              started_at = COALESCE(started_at, now()), updated_at = now()
        WHERE id = $1 AND user_id = $2 AND owner_team_agent_id = $4
          AND (owner_agent_id IS NULL OR owner_agent_id = $3) AND status IN ('queued','blocked')
          AND EXISTS (
            SELECT 1 FROM team_agent_bindings b
            JOIN api_keys k ON k.id = b.api_key_id
            JOIN agents a ON a.id = b.runtime_agent_id
            WHERE b.team_agent_id = $4 AND b.api_key_id = $5 AND b.status = 'active'
              AND b.owner_user_id = $2 AND k.revoked_at IS NULL
              AND k.user_id = $2 AND k.scope = 'api' AND a.user_id = $2 AND a.status = 'active'
          )
        RETURNING *`,
      [taskId, binding.owner_user_id, binding.runtime_agent_id, binding.team_agent_id, apiKeyId, createHash('sha256').update(leaseToken).digest('hex')]
    )
    await recordBindingEvent({
      teamAgentId: binding.team_agent_id, ownerUserId: binding.owner_user_id,
      apiKeyId, taskId, action: 'task.claim', outcome: result.rows[0] ? 'allowed' : 'denied',
    }, q)
    return result.rows[0] ? { ...result.rows[0], lease_token: leaseToken } : null
  })
}

/** Extend only the exact, still-live claim. A stale worker cannot keep a superseded lease alive. */
export async function renewTeamTaskLease(
  apiKeyId: string,
  taskId: string,
  claim: { leaseToken: string; claimGeneration: number }
): Promise<any | null> {
  const binding = await resolveTeamAgentBinding(apiKeyId)
  if (!binding) throw new TeamBindingError('binding_inactive', 'No active team role is bound to this API key.')
  if (!claim || typeof claim.leaseToken !== 'string' || !claim.leaseToken || !Number.isInteger(claim.claimGeneration)) {
    throw new TeamBindingError('claim_fence_required', 'Lease renewal requires the current claim token and generation.')
  }
  const leaseHash = createHash('sha256').update(claim.leaseToken).digest('hex')
  return await tx(async (q) => {
    const result = await q(
      `UPDATE agent_tasks SET lease_expires_at = now() + interval '5 minutes', updated_at = now()
        WHERE id = $1 AND user_id = $2 AND owner_team_agent_id = $3
          AND owner_agent_id = $4 AND status = 'in_progress'
          AND lease_token = $5 AND claim_generation = $6 AND lease_expires_at > now()
          AND EXISTS (
            SELECT 1 FROM team_agent_bindings b
            JOIN api_keys k ON k.id = b.api_key_id
            JOIN agents a ON a.id = b.runtime_agent_id
            WHERE b.team_agent_id = $3 AND b.api_key_id = $7 AND b.status = 'active'
              AND b.owner_user_id = $2 AND k.revoked_at IS NULL AND k.scope = 'api'
              AND k.user_id = $2 AND a.user_id = $2 AND a.status = 'active'
          )
        RETURNING id, status, owner_agent_id, owner_team_agent_id, claim_generation, lease_expires_at`,
      [taskId, binding.owner_user_id, binding.team_agent_id, binding.runtime_agent_id,
        leaseHash, claim.claimGeneration, apiKeyId]
    )
    await recordBindingEvent({
      teamAgentId: binding.team_agent_id, ownerUserId: binding.owner_user_id,
      apiKeyId, taskId, action: 'task.lease.renew', outcome: result.rows[0] ? 'allowed' : 'denied',
      metadata: { claim_generation: claim.claimGeneration },
    }, q)
    return result.rows[0] ?? null
  })
}

/** HERMES may release an expired lease for retry; no active worker or stale generation is reset. */
export async function recoverExpiredTeamTask(actorApiKeyId: string, taskId: string): Promise<any | null> {
  const actor = await resolveTeamAgentBinding(actorApiKeyId)
  if (!actor || actor.team_agent_id !== 'tdt_hermes' || !actor.dispatches) {
    throw new TeamBindingError('dispatch_forbidden', 'Only the active HERMES binding may recover expired team-task leases.')
  }
  return await tx(async (q) => {
    const result = await q(
      `UPDATE agent_tasks t
          SET status = 'blocked', owner_agent_id = NULL,
              lease_token = NULL, lease_expires_at = NULL,
              attempt = attempt + 1, updated_at = now()
        WHERE t.id = $1 AND t.user_id = $2 AND t.status = 'in_progress'
          AND t.lease_expires_at IS NOT NULL AND t.lease_expires_at <= now()
          AND t.owner_team_agent_id IS NOT NULL
          AND EXISTS (
            SELECT 1 FROM team_agent_bindings h
            JOIN api_keys hk ON hk.id = h.api_key_id
            JOIN agents ha ON ha.id = h.runtime_agent_id
            WHERE h.team_agent_id = 'tdt_hermes' AND h.owner_user_id = $2
              AND h.api_key_id = $3 AND h.status = 'active'
              AND hk.revoked_at IS NULL AND hk.scope = 'api' AND hk.user_id = $2
              AND ha.user_id = $2 AND ha.status = 'active'
          )
          AND EXISTS (
            SELECT 1 FROM team_agent_bindings b
            JOIN api_keys k ON k.id = b.api_key_id
            JOIN agents a ON a.id = b.runtime_agent_id
            WHERE b.team_agent_id = t.owner_team_agent_id AND b.owner_user_id = $2
              AND b.status = 'active' AND k.revoked_at IS NULL AND k.scope = 'api'
              AND k.user_id = $2 AND a.user_id = $2 AND a.status = 'active'
          )
        RETURNING t.*`,
      [taskId, actor.owner_user_id, actorApiKeyId]
    )
    await recordBindingEvent({
      teamAgentId: result.rows[0]?.owner_team_agent_id ?? 'tdt_hermes',
      actorTeamAgentId: 'tdt_hermes', ownerUserId: actor.owner_user_id,
      apiKeyId: actorApiKeyId, taskId, action: 'task.lease.recover',
      outcome: result.rows[0] ? 'allowed' : 'denied',
      metadata: result.rows[0] ? { claim_generation: result.rows[0].claim_generation } : {},
    }, q)
    return result.rows[0] ?? null
  })
}

/** Complete only a task claimed by this exact role/runtime principal in the same owner account. */
export async function completeTeamTask(
  apiKeyId: string,
  taskId: string,
  resultValue: unknown,
  artifacts?: unknown[],
  claim?: { leaseToken: string; claimGeneration: number }
): Promise<any | null> {
  const binding = await resolveTeamAgentBinding(apiKeyId)
  if (!binding) throw new TeamBindingError('binding_inactive', 'No active team role is bound to this API key.')
  if (!claim || typeof claim.leaseToken !== 'string' || !claim.leaseToken || !Number.isInteger(claim.claimGeneration)) {
    throw new TeamBindingError('claim_fence_required', 'Task completion requires the current claim lease token and generation.')
  }
  return await tx(async (q) => {
    const result = await q(
      `UPDATE agent_tasks SET status = 'completed', result = $4::jsonb,
              artifacts = COALESCE($5::jsonb, artifacts), completed_at = now(), updated_at = now(),
              lease_token = NULL, lease_expires_at = NULL
        WHERE id = $1 AND user_id = $2 AND owner_team_agent_id = $3
          AND owner_agent_id = $6 AND status = 'in_progress'
          AND lease_token = $8 AND claim_generation = $9 AND lease_expires_at > now()
          AND EXISTS (
            SELECT 1 FROM team_agent_bindings b
            JOIN api_keys k ON k.id = b.api_key_id
            JOIN agents a ON a.id = b.runtime_agent_id
            WHERE b.team_agent_id = $3 AND b.api_key_id = $7 AND b.status = 'active'
              AND b.owner_user_id = $2 AND k.revoked_at IS NULL
              AND k.user_id = $2 AND k.scope = 'api' AND a.user_id = $2 AND a.status = 'active'
          )
        RETURNING *`,
      [taskId, binding.owner_user_id, binding.team_agent_id, JSON.stringify(resultValue ?? null),
        artifacts === undefined ? null : JSON.stringify(artifacts), binding.runtime_agent_id, apiKeyId,
        createHash('sha256').update(claim.leaseToken).digest('hex'), claim.claimGeneration]
    )
    await recordBindingEvent({
      teamAgentId: binding.team_agent_id, ownerUserId: binding.owner_user_id,
      apiKeyId, taskId, action: 'task.complete', outcome: result.rows[0] ? 'allowed' : 'denied',
    }, q)
    return result.rows[0] ?? null
  })
}

/** Fail only the current role-bound claim; an expired or superseded lease cannot rewrite it. */
export async function failTeamTask(
  apiKeyId: string,
  taskId: string,
  error: string,
  claim: { leaseToken: string; claimGeneration: number }
): Promise<any | null> {
  const binding = await resolveTeamAgentBinding(apiKeyId)
  if (!binding) throw new TeamBindingError('binding_inactive', 'No active team role is bound to this API key.')
  if (!claim || typeof claim.leaseToken !== 'string' || !claim.leaseToken || !Number.isInteger(claim.claimGeneration)) {
    throw new TeamBindingError('claim_fence_required', 'Task failure requires the current claim lease token and generation.')
  }
  const leaseHash = createHash('sha256').update(claim.leaseToken).digest('hex')
  return await tx(async (q) => {
    const result = await q(
      `UPDATE agent_tasks SET status = 'failed', error = $4, attempt = attempt + 1,
              updated_at = now(), lease_token = NULL, lease_expires_at = NULL
        WHERE id = $1 AND user_id = $2 AND owner_team_agent_id = $3
          AND owner_agent_id = $5 AND status = 'in_progress'
          AND lease_token = $6 AND claim_generation = $7 AND lease_expires_at > now()
        RETURNING *`,
      [taskId, binding.owner_user_id, binding.team_agent_id, String(error || 'no reason recorded'),
        binding.runtime_agent_id, leaseHash, claim.claimGeneration]
    )
    await recordBindingEvent({
      teamAgentId: binding.team_agent_id, ownerUserId: binding.owner_user_id,
      apiKeyId, taskId, action: 'task.fail', outcome: result.rows[0] ? 'allowed' : 'denied',
    }, q)
    return result.rows[0] ?? null
  })
}

/** Read an artifact only when it belongs to a task assigned to and claimed by this team role. */
export async function readTeamTaskArtifact(
  apiKeyId: string,
  artifactId: string,
  consumerTaskId?: string | null
): Promise<any | null> {
  const binding = await resolveTeamAgentBinding(apiKeyId)
  if (!binding) throw new TeamBindingError('binding_inactive', 'No active team role is bound to this API key.')
  const artifact = await one(
    `WITH RECURSIVE consumer AS (
       SELECT id, parent_task_id, artifacts FROM agent_tasks
        WHERE id = $6 AND user_id = $2 AND owner_team_agent_id = $3
          AND owner_agent_id = $5 AND status = 'in_progress'
     ), ancestors AS (
       SELECT id, parent_task_id FROM consumer
       UNION ALL
       SELECT parent.id, parent.parent_task_id
         FROM agent_tasks parent JOIN ancestors child ON parent.id = child.parent_task_id
        WHERE parent.user_id = $2
     )
     SELECT ar.* FROM agent_artifacts ar
       JOIN agent_tasks producer ON producer.id = ar.task_id
       JOIN team_agent_bindings b ON b.team_agent_id = $3
       JOIN api_keys k ON k.id = b.api_key_id
       JOIN agents a ON a.id = b.runtime_agent_id
      WHERE ar.id = $1 AND ar.user_id = $2 AND producer.user_id = $2
        AND producer.status = 'completed'
        AND ar.id IN (SELECT jsonb_array_elements_text(COALESCE(producer.artifacts, '[]'::jsonb)))
        AND b.owner_user_id = $2 AND b.api_key_id = $4 AND b.status = 'active'
        AND k.revoked_at IS NULL AND k.scope = 'api' AND k.user_id = $2
        AND a.user_id = $2 AND a.status = 'active'
        AND (
          (producer.owner_team_agent_id = $3 AND producer.owner_agent_id = $5)
          OR (
            producer.id IN (SELECT id FROM ancestors)
            AND EXISTS (
              SELECT 1 FROM consumer c
               WHERE ar.id IN (SELECT jsonb_array_elements_text(COALESCE(c.artifacts, '[]'::jsonb)))
            )
          )
        )`,
    [artifactId, binding.owner_user_id, binding.team_agent_id, apiKeyId, binding.runtime_agent_id, consumerTaskId ?? null]
  )
  await recordBindingEvent({
    teamAgentId: binding.team_agent_id, ownerUserId: binding.owner_user_id,
    apiKeyId, action: 'artifact.read', outcome: artifact ? 'allowed' : 'denied',
    metadata: { artifact_id: artifactId, consumer_task_id: consumerTaskId ?? null },
  })
  return artifact ?? null
}

/** Owner revocation is explicit; it does not silently transfer the role to another key. */
/** Owner revocation is explicit; it does not silently transfer the role to another key. */
/** Owner revocation is explicit; it does not silently transfer the role to another key. */
export async function revokeTeamAgentRoleBinding(teamAgentId: TeamAgentRoleId, ownerUserId: string): Promise<boolean> {
  return await tx(async (q) => {
    const result = await q(
      `UPDATE team_agent_bindings SET status = 'revoked', updated_at = now()
        WHERE team_agent_id = $1 AND owner_user_id = $2 AND status = 'active'
        RETURNING api_key_id`,
      [teamAgentId, ownerUserId]
    )
    if (!result.rows[0]) return false
    await recordBindingEvent({
      teamAgentId, ownerUserId, apiKeyId: result.rows[0].api_key_id,
      action: 'role.revoke', outcome: 'allowed',
    }, q)
    return true
  })
}
