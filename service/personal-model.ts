import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { imageBuffer } from '../src/images.js'
import { extractJson } from '../src/ai.js'
import { modelWaitMarginMs, personalModelWakeMs, tiers } from '../src/capability-rules.js'
import { failure } from './auth.ts'
import { sourceKinds, sourcePackets } from './work-source-tasks.ts'

const failures = {
  MODEL_TIMEOUT: [504, '个人 AI 响应超时，请重试'],
  MODEL_CANCELLED: [499, '个人 AI 任务已取消'],
  MODEL_OFFLINE: [503, '等待本人模型上线处理'],
  MODEL_INVALID_RESULT: [502, '个人 AI 返回的结果无效，请重试'],
  MODEL_PROVIDER_ERROR: [502, '个人模型执行失败，请检查配置或额度'],
  MODEL_CONFIG: [422, '当前宿主模型配置不支持此任务'],
  MODEL_RATE_LIMIT: [429, '个人模型额度或请求频率受限，请稍后再试']
} as const

// Business validators run after the node reply. Keep their logs tied to the request or queue job.
export const modelTask = new AsyncLocalStorage<{ id: string, signal?: AbortSignal }>()
type ModelCode = keyof typeof failures
export function isModelFailure(error: any) {
  return typeof error?.code === 'string' && Object.hasOwn(failures, error.code)
}
export function modelFailureMessage(error: any) {
  return isModelFailure(error) ? failures[error.code as ModelCode][1] : undefined
}
export function modelFailure(code: ModelCode, stage: string, taskId: string = modelTask.getStore()?.id ?? randomUUID()) {
  const [status, message] = failures[code]
  console.warn('个人 AI 任务失败', { taskId, stage, code })
  return Object.assign(failure(status, message), {code, offline: code === 'MODEL_OFFLINE'})
}

export function parseModelJson(text: string, strict = false) {
  try { return strict ? JSON.parse(text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')) : extractJson(text) }
  catch { throw modelFailure('MODEL_INVALID_RESULT', 'parse') }
}

const endpoint = '/v1/teams/:teamId/personal-ai'
const fresh = "seen > now() - interval '20 seconds'"

async function currentNode(pool,actor,instance?:string, capability?:'fetch'|'sources') {
  return (
    await pool.query(
      'SELECT caps,instance FROM desk_model_nodes WHERE team_id=$1 AND owner_id=$2 AND ($3::text IS NULL OR instance=$3) AND ' +
        fresh +
        " AND CASE WHEN $4::text IS NULL THEN coalesce(caps->>'sourceOnly','false')<>'true' ELSE caps->>$4='true' END" +
        " ORDER BY CASE WHEN $4::text IS NOT NULL THEN caps->>'sourceOnly'='true' END DESC NULLS LAST,seen DESC,started_at DESC LIMIT 1",
      [actor.teamId,actor.id,instance || null,capability ?? null]
    )
  ).rows[0]
}

async function findNode(pool,actor,instance,capability,wait,signal) {
  const stop = Date.now()+personalModelWakeMs
  do {
    signal?.throwIfAborted()
    const node=await currentNode(pool,actor,instance,capability)
    if (node || !wait || Date.now()>=stop) return node
    await delay(Math.min(500,Math.max(0,stop-Date.now())),undefined,{signal})
  } while (true)
}

export async function hasPersonalTextModel(pool,actor,{wait=false,signal}={}) {
  return Boolean((await findNode(pool,actor,undefined,undefined,wait,signal))?.caps.text)
}

export function memberSourceNode(pool,actor,capability:'fetch'|'sources'='sources',signal?:AbortSignal) {
  return personalModel(pool,actor,undefined,capability,signal)
}

export async function personalModel(pool: any, actor: any, instance?: string, capability?: 'fetch'|'sources', signal = modelTask.getStore()?.signal) {
  const owner = [actor.teamId, actor.id]
  const caller = signal
  let node
  try {node=await findNode(pool,actor,instance,capability,!instance,caller)}
  catch (error) {
    if (caller?.aborted) throw modelFailure(caller.reason?.name==='TimeoutError'?'MODEL_TIMEOUT':'MODEL_CANCELLED','locate')
    throw error
  }
  if (!node) {
    if (capability) return null
    throw modelFailure('MODEL_OFFLINE', 'locate')
  }
  async function invoke(kind: 'text'|'vision'|'image'|'fetch'|'board'|'search', payload: any, signal: AbortSignal, inheritRequest = false) {
    if (!(signal instanceof AbortSignal)) throw new TypeError('个人节点调用必须提供取消信号')
    const id = randomUUID()
    const fetching=kind==='board'||kind==='search'
    if (!node.caps[fetching?'sources':kind]) throw modelFailure('MODEL_CONFIG', 'capability', id)
    const caller = inheritRequest ? modelTask.getStore()?.signal : undefined
    const duration = payload.prompts?.limits?.timeoutMs ?? payload.limits?.timeoutMs
    const wait = fetching ? 65000 : kind === 'fetch' ? 35000 : Object.values(tiers).some(tier => tier.timeoutMs === duration)
      ? duration + modelWaitMarginMs : 160000
    const limit = AbortSignal.any([signal, AbortSignal.timeout(wait), ...(caller ? [caller] : [])])
    let queued = false
    try {
      limit.throwIfAborted()
      await pool.query(
        `INSERT INTO desk_model_calls(id,team_id,owner_id,kind,payload,instance)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [id, ...owner, kind, JSON.stringify(payload), node.instance]
      )
      queued = true
      while (true) {
        limit.throwIfAborted()
        const row = (
          await pool.query(
            `SELECT c.result,c.error,c.model_label,n.seen > now()-interval '20 seconds' AS online
          FROM desk_model_calls c LEFT JOIN desk_model_nodes n USING(team_id,owner_id,instance) WHERE c.id=$1`,
            [id]
          )
        ).rows[0]
        if (row?.error) {
          const code = Object.hasOwn(failures, row.error) ? row.error as ModelCode : 'MODEL_PROVIDER_ERROR'
          throw modelFailure(code, 'node', id)
        }
        if (row?.result != null) {
          if (!fetching && kind !== 'image' && kind !== 'fetch' && (typeof row.result.text !== 'string' ||
              (!row.result.text.trim() && row.result.finish !== 'length')))
            throw modelFailure('MODEL_INVALID_RESULT', 'decode-text', id)
          return { ...row.result, model: row.model_label ?? '', callId: id }
        }
        if (!row?.online) throw modelFailure('MODEL_OFFLINE', 'poll', id)
        await delay(250, undefined, { signal: limit })
      }
    } catch (error) {
      if (limit.aborted) throw modelFailure(limit.reason?.name === 'TimeoutError' ? 'MODEL_TIMEOUT' : 'MODEL_CANCELLED', 'wait', id)
      throw error
    } finally {
      if (queued) await pool.query('DELETE FROM desk_model_calls WHERE id=$1', [id])
    }
  }
  return {
    capabilities: node.caps,
    call: invoke,
    text: async (prompts: any, signal: AbortSignal, images: any[] = []) =>
      (await invoke(images.length ? 'vision' : 'text', { prompts, images }, signal, true)).text,
    image: async (prompt: string, signal: AbortSignal, refs: any[] = []) => {
      if (refs.length) throw modelFailure('MODEL_CONFIG', 'image-references')
      const result = await invoke('image', { prompt }, signal, true)
      try { return imageBuffer(Buffer.from(result.base64, 'base64')) }
      catch { throw modelFailure('MODEL_INVALID_RESULT', 'decode-image', result.callId) }
    }
  }
}

export function registerPersonalModels(app: any, pool: any, verify: any, tick: any) {
  const running = new Set<string>()
  app.get(endpoint + '/latest', async (req: any) => ({
    last:
      (
        await pool.query(
          'SELECT kind,model_label,completed_at FROM desk_model_receipts WHERE team_id=$1 AND owner_id=$2 AND kind NOT IN (\'board\',\'search\') ORDER BY completed_at DESC LIMIT 1',
          [req.actor.teamId, req.actor.id]
        )
      ).rows[0] || null
  }))
  app.post(endpoint + '/claim', async (req: any, reply: any) => {
    reply.header('cache-control','no-store')
    const actor = req.actor,
      owner = [actor.teamId, actor.id],
      key = JSON.stringify(owner)
    const instance = req.body?.instance
    if (typeof instance !== 'string' || !/^[0-9a-f-]{36}$/i.test(instance))
      throw failure(400, '个人节点标识无效')
    const caps = Object.fromEntries(['text','vision','image','fetch','sources','sourceOnly'].map(k=>[k,req.body?.caps?.[k]===true]))
    if (caps.sourceOnly) caps.text=caps.vision=caps.image=false
    const reported = req.body?.caps?.maxOutput
    const maxOutput = Number.isSafeInteger(reported) && reported > 0 ? reported : null
    const labels = Object.fromEntries(['model','provider'].map(k => [k,
      typeof req.body?.caps?.[k] === 'string' ? req.body.caps[k].slice(0,160) : '']))
    await pool.query(
      `INSERT INTO desk_model_nodes(team_id,owner_id,caps,instance) VALUES ($1,$2,$3,$4)
      ON CONFLICT(team_id,owner_id,instance) DO UPDATE SET caps=excluded.caps,seen=now()`,
      [...owner, JSON.stringify({ ...caps, ...labels, maxOutput }), instance]
    )
    await pool.query("DELETE FROM desk_model_calls WHERE created_at < now()-interval '6 minutes'")
    await pool.query("DELETE FROM desk_model_nodes WHERE seen < now()-interval '1 day'")
    const working = running.has(key)
    if ((caps.text || caps.image) && !req.body?.busy && verify && !working) {
      running.add(key)
      const check = async () => {
        const who = await verify(req.headers.authorization.slice(7))
        if (who.id !== actor.id || !who.teamIds.includes(actor.teamId)) throw failure(403, '成员授权已失效')
      }
      const tickId = randomUUID()
      void personalModel(pool, actor, instance)
        .then((model) => modelTask.run({ id: tickId }, () => tick(pool, check, { actor, model })))
        .catch((err) => console.warn('个人任务处理失败', { taskId: tickId, stage: 'tick', code: isModelFailure(err) ? err.code : 'TICK_FAILED' }))
        .finally(() => running.delete(key))
    }
    if (req.body?.busy) {
      const observed = await pool.query(
        `SELECT 1 FROM desk_model_calls WHERE team_id=$1 AND owner_id=$2
        AND instance=$3 AND id=$4 AND lease=$5 AND result IS NULL AND error IS NULL`,
        [...owner, instance, req.body.id, req.body.lease]
      )
      return { task: null, active: Boolean(observed.rowCount) }
    }
    const lease = randomUUID()
    const row = (
      await pool.query(
        `UPDATE desk_model_calls SET lease=$3 WHERE id=(
      SELECT id FROM desk_model_calls WHERE team_id=$1 AND owner_id=$2 AND lease IS NULL AND kind=ANY($4::text[]) AND instance=$5
      ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING id,kind,payload`,
        [...owner, lease, [...['text','vision','image','fetch'].filter(k=>caps[k]), ...(caps.sources?sourceKinds:[])], instance]
      )
    ).rows[0]
    return { task: row ? { ...row, lease } : null, ...(working && {working:true}) }
  })
  app.post(endpoint + '/result', { bodyLimit: 16 * 1024 * 1024 }, async (req: any) => {
    const { id, lease, result, error } = req.body || {}
    if (!id || !lease) throw failure(400, '缺少任务标识')
    const finish = result?.finish === 'length' ? 'length' : 'stop'
    const validText = typeof result?.text === 'string' && (!!result.text.trim() || finish === 'length') && result.text.length <= 200000
    const validImage = typeof result?.base64 === 'string' && !!result.base64 && result.base64.length <= 15_000_000
    const nodeError = error
      ? (typeof error === 'string' && Object.hasOwn(failures, error) ? error : 'MODEL_PROVIDER_ERROR')
      : null
    const validFetch = !validImage && (result?.refused === true ||
      (typeof result?.text === 'string' && result.text.length <= 16000 && typeof result.url === 'string' && result.url.length <= 4096))
    const packets=sourcePackets(result?.packets)
    const kinds = [...(packets ? sourceKinds : []), ...(validText && !validImage ? ['text', 'vision'] : []),
      ...(validImage && !validText ? ['image'] : []), ...(validFetch ? ['fetch'] : [])]
    const payload = {
      ...(packets ? { packets } : {}),
      ...(validText ? { text: result.text, finish } : {}),
      ...(validImage ? { base64: result.base64 } : {}),
      ...(validFetch ? (result.refused ? { refused: true } : { text: result.text, url: result.url,
        title: typeof result.title === 'string' ? result.title.slice(0, 2000) : null }) : {})
    }
    const owner=[req.actor.teamId,req.actor.id]
    const {rows:[call]}=await pool.query(
      "SELECT kind,payload->>'credential' AS credential FROM desk_model_calls WHERE id=$1 AND lease=$2 AND team_id=$3 AND owner_id=$4 AND instance=$5",
      [id,lease,...owner,req.body.instance])
    const source=call?.kind==='board'||call?.kind==='search'
    const safePayload=source ? JSON.stringify({packets}) : JSON.stringify(payload)
    const echoed=source && call.credential && safePayload.includes(JSON.stringify(call.credential).slice(1,-1))
    // Even a malformed reply must finish its own lease, so its caller gets a 502 before the deadline.
    const updated = await pool.query(
      `WITH completed AS (
        UPDATE desk_model_calls SET
          payload = CASE WHEN kind IN ('board','search') THEN '{}'::jsonb ELSE payload END,
          result = CASE WHEN $6::text IS NULL AND kind=ANY($9::text[]) THEN $5::jsonb END,
          error = coalesce($6, CASE WHEN NOT (kind=ANY($9)) THEN 'MODEL_INVALID_RESULT' END),
          model_label = CASE WHEN $6::text IS NULL AND kind=ANY($9::text[]) THEN $7::text END
        WHERE id=$1 AND lease=$2 AND team_id=$3 AND owner_id=$4 AND instance=$8
          AND result IS NULL AND error IS NULL AND created_at > now()-interval '5 minutes'
        RETURNING id,team_id,owner_id,kind,error
      )
      INSERT INTO desk_model_receipts(call_id,team_id,owner_id,kind,model_label)
      SELECT id,team_id,owner_id,kind,CASE WHEN error IS NULL THEN $7 ELSE '执行失败' END
      FROM completed RETURNING call_id`,
      [id, lease, ...owner, !nodeError && !echoed && kinds.length ? safePayload : null,
        echoed ? 'MODEL_INVALID_RESULT' : nodeError, source ? '宿主公网直连' : typeof result?.model === 'string' ? result.model.slice(0, 160) : '本人节点',
        req.body.instance, kinds]
    )
    if (!updated.rowCount) throw failure(409, '任务已过期或不属于当前成员')
    return { ok: true }
  })
}
