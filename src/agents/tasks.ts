/**
 * Durable task spine (PH2-004).
 *
 * Before this module a delegated job was prose: the parent wrote "QA: verify the patch" into its
 * report, the child ran once, and nothing durable recorded who owned the work, whether it was the
 * first attempt, or why the last attempt failed. So the team could not be asked "how often does a
 * stage succeed first time" — the answer did not exist anywhere, and a rework looked exactly like
 * a fresh job.
 *
 * The rule this module adds: a job is a row, and the row is the state machine. A task is created
 * once, claimed by exactly one owner, and then completed or failed. Claim is a single atomic
 * `UPDATE ... WHERE status IN ('queued','blocked')`, so two agents racing for the same job cannot
 * both win — the loser gets null and must look for other work. Because the row outlives the run
 * that touched it, attempt > 1 counts rework and completed-with-attempt-1 counts first-pass
 * success, which is the measurement the whole table exists for.
 *
 * What is deliberately not here: no implicit retry and no silent reopen. Completing a task that is
 * not in progress is refused, and failing a task that already reached a terminal state is refused,
 * so a late or duplicated call cannot rewrite the record of what happened.
 */

import { randomBytes } from 'node:crypto'
import { query, one } from '../db/index.js'

/** Every state the database CHECK constraint allows. Kept in one place so callers stop guessing. */
export const TASK_STATUSES = [
  'queued',
  'in_progress',
  'blocked',
  'review',
  'completed',
  'failed',
  'cancelled',
] as const

export type TaskStatus = (typeof TASK_STATUSES)[number]

/** States a task never leaves. A failure or a completion after this point would rewrite history. */
const TERMINAL_STATUSES: TaskStatus[] = ['completed', 'cancelled']

export type AgentTaskRow = {
  id: string
  correlation_id: string
  pipeline_id: string | null
  stage_id: string | null
  title: string
  instruction: string
  owner_agent_id: string | null
  status: TaskStatus
  priority: string | null
  parent_task_id: string | null
  attempt: number
  artifacts: unknown
  result: unknown
  error: string | null
  created_at: string | Date
  updated_at: string | Date | null
  started_at: string | Date | null
  completed_at: string | Date | null
  lease_token: string | null
  lease_expires_at: string | Date | null
  claim_generation: number
}

export type CreateTaskInput = {
  /** The chain the job belongs to. Inherited by delegated runs, so a task is never orphaned. */
  correlationId: string
  title: string
  instruction: string
  pipelineId?: string | null
  stageId?: string | null
  priority?: string | null
  parentTaskId?: string | null
  /** Artifact addresses already known at creation. Normally empty; completion fills it in. */
  artifacts?: unknown[]
  /** Caller-supplied address, for idempotent replays. Generated when absent. */
  id?: string
}

/**
 * A refusal the caller can branch on. `code` is stable; the message is for a human reading logs.
 * Distinct from a database error: this means the request was understood and is not allowed.
 */
export class TaskConflictError extends Error {
  code: 'invalid_input' | 'not_found' | 'not_in_progress' | 'terminal' | 'idempotency_conflict'
  status: string | null

  constructor(code: TaskConflictError['code'], message: string, status: string | null = null) {
    super(message)
    this.name = 'TaskConflictError'
    this.code = code
    this.status = status
  }
}

export const DEFAULT_TASK_LEASE_MS = 10 * 60 * 1000

function newLeaseToken(): string {
  return randomBytes(24).toString('hex')
}

function validLeaseMs(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1_000 || value > 60 * 60 * 1000) {
    throw new TaskConflictError('invalid_input', 'lease duration must be between 1000 and 3600000 milliseconds')
  }
  return value
}

export function newTaskId(): string {
  return `tsk_${randomBytes(12).toString('hex')}`
}

function required(value: unknown, field: string): string {
  const text = typeof value === 'string' ? value.trim() : ''
  if (!text) throw new TaskConflictError('invalid_input', `a task needs ${field}`)
  return text
}

/**
 * Create one task in the only state a new task may start in: queued, attempt 1, no owner.
 *
 * Owner and attempt are deliberately not inputs. A job that begins owned is a job nobody claimed,
 * and a job that begins at attempt 2 is a rework whose first attempt was never recorded.
 */
export async function createTask(input: CreateTaskInput): Promise<AgentTaskRow> {
  const correlationId = required(input.correlationId, 'a correlation_id')
  const title = required(input.title, 'a title')
  const instruction = required(input.instruction, 'an instruction')
  const id = typeof input.id === 'string' && input.id.trim() ? input.id.trim() : newTaskId()

  const pipelineId = input.pipelineId ?? null
  const stageId = input.stageId ?? null
  const priority = input.priority ?? null
  const parentTaskId = input.parentTaskId ?? null
  const artifacts = input.artifacts ?? []
  const row = (await one(
    `INSERT INTO agent_tasks
       (id, correlation_id, pipeline_id, stage_id, title, instruction,
        status, priority, parent_task_id, attempt, artifacts)
     VALUES ($1,$2,$3,$4,$5,$6,'queued',$7,$8,1,$9::jsonb)
     ON CONFLICT (id) DO NOTHING
     RETURNING *`,
    [id, correlationId, pipelineId, stageId, title, instruction, priority, parentTaskId, JSON.stringify(artifacts)]
  )) as AgentTaskRow | null

  if (row) return row

  // A stable caller-supplied id makes retries safe, but only for the same immutable request.
  // A duplicate id with a different payload is a conflict, never an overwrite.
  const existing = (await one(`SELECT * FROM agent_tasks WHERE id = $1`, [id])) as AgentTaskRow | null
  if (!existing) throw new TaskConflictError('not_found', `task ${id} was not created`)
  const same = existing.correlation_id === correlationId
    && existing.pipeline_id === pipelineId
    && existing.stage_id === stageId
    && existing.title === title
    && existing.instruction === instruction
    && existing.priority === priority
    && existing.parent_task_id === parentTaskId
    // artifacts and result are mutable execution state; they must not invalidate a replay.
  if (!same) throw new TaskConflictError('idempotency_conflict', `task id ${id} already exists with a different payload`)
  return existing
}

/**
 * Claim a task for one agent, or lose.
 *
 * One statement does the whole decision: the row only matches while it is queued or blocked, so
 * Postgres serialises the two UPDATEs and the second sees status = 'in_progress' and matches
 * nothing. That is why this returns null rather than throwing — losing a race is ordinary, and the
 * caller should go look for another job. started_at keeps the first claim, so a task that was
 * blocked and reclaimed still reports when work actually began.
 */
export async function claimTask(id: string, ownerAgentId: string, leaseMs = DEFAULT_TASK_LEASE_MS): Promise<AgentTaskRow | null> {
  const taskId = required(id, 'an id')
  const owner = required(ownerAgentId, 'an owner agent id')
  const token = newLeaseToken()
  return (await one(
    `UPDATE agent_tasks
        SET status = 'in_progress',
            owner_agent_id = $2,
            lease_token = $3,
            lease_expires_at = clock_timestamp() + ($4::bigint * interval '1 millisecond'),
            claim_generation = claim_generation + 1,
            started_at = COALESCE(started_at, now()),
            updated_at = now()
      WHERE id = $1 AND status IN ('queued','blocked')
      RETURNING *`,
    [taskId, owner, token, validLeaseMs(leaseMs)]
  )) as AgentTaskRow | null
}

/**
 * Complete a task that is in progress.
 *
 * The WHERE clause is the guard, not a read-then-write check: a task that is queued, already
 * completed, or failed cannot be marked complete by a late caller. A refusal distinguishes a
 * missing row from a row in the wrong state, because those are different bugs.
 */
export async function completeTask(id: string, ownerAgentId: string, result: unknown, leaseToken: string, artifacts?: unknown[]): Promise<AgentTaskRow> {
  const taskId = required(id, 'an id')
  const owner = required(ownerAgentId, 'the claimed owner agent id')
  const token = required(leaseToken, 'the active lease token')
  const row = (await one(
    `UPDATE agent_tasks
        SET status = 'completed',
            lease_token = NULL,
            lease_expires_at = NULL,
            result = $2::jsonb,
            artifacts = COALESCE($3::jsonb, artifacts),
            completed_at = now(),
            updated_at = now()
      WHERE id = $1 AND status = 'in_progress' AND owner_agent_id = $4
        AND lease_token = $5 AND lease_expires_at > clock_timestamp()
      RETURNING *`,
    [taskId, JSON.stringify(result ?? null), artifacts === undefined ? null : JSON.stringify(artifacts), owner, token]
  )) as AgentTaskRow | null
  if (row) return row
  throw await refusal(taskId, 'not_in_progress', 'complete')
}

/**
 * Record a failed attempt and increment the attempt counter.
 *
 * The increment is what makes rework measurable: the next attempt of this task is attempt 2, so a
 * pipeline that keeps sending work back is visible in the data instead of only in the report. A
 * failed task is not directly claimable — claim accepts queued and blocked — so a retry has to
 * move it back to 'blocked' or 'queued' explicitly, which keeps "who asked for the retry" in the
 * audit trail rather than hidden inside a retry loop.
 */
export async function failTask(id: string, ownerAgentId: string, error: string, leaseToken: string): Promise<AgentTaskRow> {
  const taskId = required(id, 'an id')
  const owner = required(ownerAgentId, 'the claimed owner agent id')
  const reason = String(error ?? '').trim() || 'no reason recorded'
  const token = required(leaseToken, 'the active lease token')
  const row = (await one(
    `UPDATE agent_tasks
        SET status = 'failed',
            lease_token = NULL,
            lease_expires_at = NULL,
            error = $2,
            attempt = attempt + 1,
            updated_at = now()
      WHERE id = $1 AND status = 'in_progress' AND owner_agent_id = $3
        AND lease_token = $4 AND lease_expires_at > clock_timestamp()
      RETURNING *`,
    [taskId, reason, owner, token]
  )) as AgentTaskRow | null
  if (row) return row
  throw await refusal(taskId, 'not_in_progress', 'fail')
}

/**
 * Claim the next available task from the queue. The row lock and update live in one statement:
 * competing workers skip a row already locked by another claimant and cannot receive the same id.
 */
export async function claimNextTask(ownerAgentId: string, pipelineId?: string | null, leaseMs = DEFAULT_TASK_LEASE_MS): Promise<AgentTaskRow | null> {
  const owner = required(ownerAgentId, 'an owner agent id')
  const token = newLeaseToken()
  return (await one(
    `WITH candidate AS (
       SELECT id
         FROM agent_tasks
        WHERE status IN ('queued','blocked')
          AND ($2::text IS NULL OR pipeline_id = $2)
        ORDER BY CASE priority
          WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 WHEN 'low' THEN 3 ELSE 4
        END, created_at, id
        LIMIT 1
        FOR UPDATE SKIP LOCKED
     )
     UPDATE agent_tasks AS task
        SET status = 'in_progress',
            owner_agent_id = $1,
            lease_token = $3,
            lease_expires_at = clock_timestamp() + ($4::bigint * interval '1 millisecond'),
            claim_generation = task.claim_generation + 1,
            started_at = COALESCE(task.started_at, now()),
            updated_at = now()
       FROM candidate
      WHERE task.id = candidate.id
        AND task.status IN ('queued','blocked')
      RETURNING task.*`,
    [owner, pipelineId ?? null, token, validLeaseMs(leaseMs)]
  )) as AgentTaskRow | null
}

/** Renew a live lease. An expired or superseded worker cannot resurrect its authority. */
export async function renewTaskLease(id: string, ownerAgentId: string, leaseToken: string, leaseMs = DEFAULT_TASK_LEASE_MS): Promise<AgentTaskRow> {
  const taskId = required(id, 'an id')
  const owner = required(ownerAgentId, 'the claimed owner agent id')
  const token = required(leaseToken, 'the active lease token')
  const row = await one(
    `UPDATE agent_tasks
        SET lease_expires_at = clock_timestamp() + ($4::bigint * interval '1 millisecond'), updated_at = now()
      WHERE id = $1 AND status = 'in_progress' AND owner_agent_id = $2
        AND lease_token = $3 AND lease_expires_at > clock_timestamp()
      RETURNING *`,
    [taskId, owner, token, validLeaseMs(leaseMs)]
  ) as AgentTaskRow | null
  if (row) return row
  throw await refusal(taskId, 'not_in_progress', 'renew its lease')
}

/** Requeue expired in-flight work. The old token is cleared; the next claim gets a new fence. */
export async function reclaimExpiredTasks(limit = 25, pipelineId?: string | null, correlationId?: string | null): Promise<AgentTaskRow[]> {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw new TaskConflictError('invalid_input', 'reclaim limit must be between 1 and 100')
  }
  const result = await query(
    `WITH expired AS (
       SELECT id FROM agent_tasks
        WHERE status = 'in_progress' AND lease_expires_at IS NOT NULL AND lease_expires_at <= clock_timestamp()
          AND ($2::text IS NULL OR pipeline_id = $2)
          AND ($3::text IS NULL OR correlation_id = $3)
        ORDER BY lease_expires_at, id
        LIMIT $1 FOR UPDATE SKIP LOCKED
     )
     UPDATE agent_tasks AS task
        SET status = 'queued', owner_agent_id = NULL, lease_token = NULL,
            lease_expires_at = NULL, attempt = attempt + 1,
            error = COALESCE(error, 'Lease expired; task requeued for recovery'), updated_at = now()
       FROM expired
      WHERE task.id = expired.id AND task.status = 'in_progress'
        AND task.lease_expires_at <= clock_timestamp()
      RETURNING task.*`,
    [limit, pipelineId ?? null, correlationId ?? null]
  )
  return result.rows as AgentTaskRow[]
}

/** Every task in one pipeline, oldest first, so a pipeline reads as the sequence it was. */
export async function listTasksByPipeline(pipelineId: string): Promise<AgentTaskRow[]> {
  const pipeline = required(pipelineId, 'a pipeline id')
  const res = await query(
    `SELECT * FROM agent_tasks WHERE pipeline_id = $1 ORDER BY created_at, id`,
    [pipeline]
  )
  return res.rows as AgentTaskRow[]
}

/**
 * Explain a refusal. The losing branch runs only when nothing matched, so the extra read costs
 * nothing on the happy path and turns "no row" into either not_found or the actual state.
 */
async function refusal(taskId: string, code: 'not_in_progress' | 'terminal', verb: string): Promise<TaskConflictError> {
  const row = (await one(`SELECT status FROM agent_tasks WHERE id = $1`, [taskId])) as { status: string } | null
  if (!row) return new TaskConflictError('not_found', `no task ${taskId} to ${verb}`, null)
  const status = String(row.status)
  if (TERMINAL_STATUSES.includes(status as TaskStatus)) {
    return new TaskConflictError('terminal', `task ${taskId} is ${status}; a terminal task cannot ${verb}`, status)
  }
  return new TaskConflictError(code, `task ${taskId} is ${status}, not in_progress; refusing to ${verb}`, status)
}

/** True when the state can never change again. Exposed so callers do not re-derive the list. */
export function isTerminalStatus(status: string): boolean {
  return TERMINAL_STATUSES.includes(status as TaskStatus)
}
