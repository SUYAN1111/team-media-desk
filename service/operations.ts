import { createHash, randomUUID } from 'node:crypto'
import { modelWaitMarginMs, operationMaxMs, personalModelWakeMs, tiers } from '../src/capability-rules.js'
import { failure, lockedMemberRole } from './auth.ts'
import { transaction } from './core.ts'
import { modelTask } from './personal-model.ts'
import { publicRecommendationCandidates } from './visibility.ts'

const endpoint = '/v1/teams/:teamId/operations'
const expiredProblem = '服务重启，请重试'
const leaseMs = 45000
const renewalMs = 20000
const executors = new Map<string, { controller: AbortController, holder: string, remaining: number }>()
const executionKey = (teamId: string, id: string) => JSON.stringify([teamId, id])

type Actor = { teamId: string, id: string, role?: string }
type Completion = (tx, actor: Actor, result: any) => Promise<any>
type Context = { signal: AbortSignal, operationId: string, heartbeat: () => Promise<void>,
  commit: (write: Completion) => void }
type Work = (ctx: Context) => Promise<any>
type Claim = { teamId: string, ownerId: string, id: string, holder: string, budget: number, duration: number }
type SideEffect = {
  onHeartbeat?: (operationId: string) => Promise<void>,
  onFailure?: (error: unknown, operationId: string) => Promise<void>
}

export function useModelAttempt(teamId: string, operationId?: string) {
  if (!operationId) return
  const executor = executors.get(executionKey(teamId, operationId))
  if (!executor || executor.controller.signal.aborted || executor.remaining <= 0)
    throw failure(409, '操作已取消或超出模型调用预算')
  executor.remaining -= 1
}

function stableJson(value: any): any {
  if (Array.isArray(value)) return value.map(stableJson)
  if (value && typeof value === 'object')
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, stableJson(value[key])]))
  return value
}

const owned = "team_id=$1 AND id=$2 AND owner_id=$3"
const alive = "status='running' AND holder=$4 AND lease_until>now() AND deadline>now()"

export async function appendOperationRun(db, actor: Actor, id: string, runId: string) {
  const executor = executors.get(executionKey(actor.teamId, id))
  if (!executor || executor.controller.signal.aborted) return
  await db.query("UPDATE desk_operations SET run_ids=run_ids||jsonb_build_array($5::text) WHERE " +
    owned + ' AND ' + alive, [actor.teamId, id, actor.id, executor.holder, runId])
}

export async function startOperation(pool, req, kind: string, subject: { kind: string, id: string } | undefined,
  plannedCalls: number | (() => number), work: Work, tier = tiers.large,
  reserve?: (tx, actor: Actor) => Promise<object | void>, sideEffect?: SideEffect) {
  const requestKey = req.headers['idempotency-key']
  if (typeof requestKey !== 'string' || !requestKey.length || requestKey.length > 200)
    throw failure(422, '缺少本次操作标识')
  const hash = createHash('sha256').update(JSON.stringify(stableJson(req.body ?? {}))).digest('hex')
  let claim: Claim | undefined
  const accepted = await transaction(pool, req, true, async (tx, actor) => {
    const registration=await reserve?.(tx, actor)
    const calls=typeof plannedCalls==='function'?plannedCalls():plannedCalls
    if (!Number.isSafeInteger(calls) || calls < 1) throw new TypeError('长操作调用预算无效')
    const duration=Math.min(operationMaxMs,personalModelWakeMs+calls*(tier.timeoutMs+modelWaitMarginMs))
    const id = randomUUID(), holder = randomUUID()
    const args = [actor.teamId, id, actor.id, kind, requestKey, subject?.kind ?? '', subject?.id ?? '',
      leaseMs, duration, holder, hash, JSON.stringify(registration??{})]
    const inserted = await tx.query(
      "INSERT INTO desk_operations(team_id,id,owner_id,kind,request_key,subject_kind,subject_id,status,lease_until,deadline,holder,request_hash,registration) " +
      "VALUES($1,$2,$3,$4,$5,$6,$7,'running',now()+$8::integer*interval '1 millisecond',now()+$9::integer*interval '1 millisecond',$10,$11,$12::jsonb) " +
      "ON CONFLICT(team_id,owner_id,request_key) DO NOTHING RETURNING id", args)
    if (inserted.rowCount) {
      claim = { teamId: actor.teamId, ownerId: actor.id, id, holder, budget: calls, duration }
      return { operationId: id }
    }
    const { rows: [previous] } = await tx.query(
      'SELECT id,kind,request_hash FROM desk_operations WHERE team_id=$1 AND owner_id=$2 AND request_key=$3',
      [actor.teamId, actor.id, requestKey])
    if (!previous || previous.kind !== kind || previous.request_hash !== hash)
      throw failure(409, '该重试标识已用于另一项操作')
    return { operationId: previous.id }
  })
  if (claim) {
    const claimed = claim
    setImmediate(() => void execute(pool, claimed, work, sideEffect))
  }
  return accepted
}

async function expire(db, claim: Claim) {
  await db.query("UPDATE desk_operations SET status='failed',problem=$5,finished_at=now() WHERE " +
    owned + " AND holder=$4 AND status='running' AND (lease_until<=now() OR deadline<=now())",
    [claim.teamId, claim.id, claim.ownerId, claim.holder, expiredProblem])
}

async function execute(pool, claim: Claim, work: Work, sideEffect?: SideEffect) {
  const { teamId, id, ownerId, holder } = claim
  const key = executionKey(teamId, id)
  const controller = new AbortController()
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(claim.duration)])
  executors.set(key, { controller, holder, remaining: claim.budget })
  const args = [teamId, id, ownerId, holder]
  let finish: Completion | undefined
  async function heartbeat() {
    signal.throwIfAborted()
    const result = await pool.query(
      "UPDATE desk_operations SET lease_until=now()+$5::integer*interval '1 millisecond' WHERE " + owned + ' AND ' + alive,
      [...args, leaseMs])
    if (!result.rowCount) controller.abort()
    signal.throwIfAborted()
    await sideEffect?.onHeartbeat?.(id)
  }
  const interval = setInterval(() => void heartbeat().catch(() => controller.abort()), renewalMs)
  interval.unref()
  try {
    await heartbeat()
    const result = await modelTask.run({ id, signal }, () => work({
      signal, operationId: id, heartbeat,
      commit(write) {
        if (finish) throw new TypeError('长操作只允许一个写回事务')
        finish = write
      }
    }))
    signal.throwIfAborted()
    const tx = await pool.connect()
    try {
      await tx.query('BEGIN')
      const role = await lockedMemberRole(tx, { teamId, id: ownerId }, true)
      if (!role) throw failure(403, '工作台访问权已撤回')
      const current = await tx.query('SELECT 1 FROM desk_operations WHERE ' + owned + ' AND ' + alive + ' FOR UPDATE', args)
      if (!current.rowCount) throw failure(409, expiredProblem)
      const committed = finish ? await finish(tx, { teamId, id: ownerId, role }, result) : result
      const saved = await tx.query(
        "UPDATE desk_operations SET status='done',result=$5::jsonb,finished_at=now() WHERE " + owned +
        ' AND ' + alive.replaceAll('now()', 'clock_timestamp()'),
        [...args, JSON.stringify(committed ?? null)])
      if (!saved.rowCount) throw failure(409, expiredProblem)
      await tx.query('COMMIT')
    } catch (error) {
      await tx.query('ROLLBACK')
      throw error
    } finally {
      tx.release()
    }
  } catch (error: any) {
    const problem = error.statusCode === 409 && error.message !== expiredProblem ? '内容已被修改，请重新运行'
      : error.statusCode >= 400 && error.statusCode < 600 ? error.message : '操作未完成，请重试'
    try {
      await sideEffect?.onFailure?.(error,id)
    } catch {
      console.warn('长操作业务状态写入失败', {operationId:id,code:'OPERATION_SIDE_EFFECT_FAILED'})
    }
    try {
      await expire(pool, claim)
      await pool.query(
        "UPDATE desk_operations SET status='failed',problem=$5,finished_at=now() WHERE " + owned + ' AND ' + alive,
        [...args, problem])
    } catch {
      console.warn('长操作状态写入失败', { operationId: id, code: 'OPERATION_WRITE_FAILED' })
    }
  } finally {
    clearInterval(interval)
    executors.delete(key)
  }
}

export function registerOperations(app, pool) {
  app.get(endpoint + '/:id', async (req, reply) => {
    reply.header('cache-control', 'no-store')
    return transaction(pool, req, false, async (tx, actor) => {
      const args = [actor.teamId, req.params.id, actor.id]
      await tx.query("UPDATE desk_operations SET status='failed',problem=$4,finished_at=now() WHERE " +
        owned + " AND status='running' AND (lease_until<=now() OR deadline<=now())", [...args, expiredProblem])
      const { rows: [row] } = await tx.query('SELECT kind,status,result,problem FROM desk_operations WHERE ' + owned, args)
      if (!row) throw failure(404, '操作不存在')
      const {kind,...response}=row
      if (kind==='making-recommend' && Array.isArray(response.result?.candidates))
        response.result.candidates=publicRecommendationCandidates(response.result.candidates)
      return response
    })
  })
  app.post(endpoint + '/:id/cancel', async req => {
    const result = await transaction(pool, req, true, async (tx, actor) => {
      const args = [actor.teamId, req.params.id, actor.id]
      const { rows: [cancelled] } = await tx.query(
        "UPDATE desk_operations SET status='cancelled',problem='操作已取消',finished_at=now() WHERE " + owned +
        " AND status='running' RETURNING status", args)
      if (cancelled) return cancelled
      const { rows: [row] } = await tx.query('SELECT status FROM desk_operations WHERE ' + owned, args)
      if (!row) throw failure(404, '操作不存在')
      return row
    })
    if (result.status === 'cancelled') executors.get(executionKey(req.actor.teamId, req.params.id))?.controller.abort()
    return result
  })
}
