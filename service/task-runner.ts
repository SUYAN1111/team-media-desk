import { createHash, randomUUID } from 'node:crypto'
import { checkEvidenceRefs, commonRules, evidenceBlock, evidencePointers } from '../src/ai-tasks/common.js'
import { tiers } from '../src/capability-rules.js'
import { imageBuffer } from '../src/images.js'
import { isModelFailure, modelFailure, personalModel } from './personal-model.ts'
import { definitionOf, ensureCardInitialized } from './task-cards.ts'
import { appendOperationRun, useModelAttempt } from './operations.ts'

type Evidence = { id: string, label: string, text: string,
  source?: { kind?: string, id?: string, version?: number, field?: string, readBy?: string, readByMemberId?: string } }
type Execution = { subject?: { kind: string, id: string }, operationId?: string, signal: AbortSignal }
type Input = Execution & { evidence: Evidence[], payload?: any, images?: any[],
  onInvoke?: () => Promise<void>,
  validate?: (value: any, context: { evidence: Evidence[], payload: any }) => { ok: boolean, value?: any } }

/**
 * Output formats are written like `{items:[{id,role}]}`, and models sometimes copy the bare keys. Quote an identifier
 * only where a key can stand (after `{` or `,`, before `:`) and never inside a string, so text is left untouched.
 */
function quoteBareKeys(text: string) {
  let out = '', inString = false, last = ''
  for (let index = 0; index < text.length; index++) {
    const char = text[index]
    if (inString) {
      out += char
      if (char === '\\') out += text[++index] ?? ''
      else if (char === '"') inString = false
      continue
    }
    if (char === '"') inString = true
    const key = (last === '{' || last === ',') && /^[A-Za-z_$][\w$]*(?=\s*:)/.exec(text.slice(index))
    if (key) {
      out += '"' + key[0] + '"'
      index += key[0].length - 1
      last = '"'
      continue
    }
    out += char
    if (!/\s/.test(char)) last = char
  }
  return out
}

export function strictJson(text: string) {
  // One whole JSON object, optionally inside a single ```json fence; prose around it is still refused.
  const body = text.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, '$1')
  for (const candidate of [body, quoteBareKeys(body)]) {
    try {
      const value = JSON.parse(candidate)
      return value && typeof value === 'object' && !Array.isArray(value) ? value : null
    } catch { /* try the next reading */ }
  }
  return null
}

function cardParameters(card, stage: string, maxOutput: number | null) {
  const tier = card.stageTier?.[stage] ?? card.tier
  const budget = tiers[tier]
  return { tier, maxTokens: Math.min(maxOutput ?? budget.maxTokens, budget.maxTokens), timeoutMs: budget.timeoutMs,
    outputSpecHash: createHash('sha256').update(card.output[stage]).digest('hex') }
}

async function activeCard(pool, actor, cardId: string) {
  const tx = await pool.connect()
  try {
    await tx.query('BEGIN')
    const version = await ensureCardInitialized(tx, actor.teamId, cardId)
    await tx.query('COMMIT')
    return version
  } catch (error) {
    await tx.query('ROLLBACK')
    throw error
  } finally {
    tx.release()
  }
}

export async function activeCardVersion(pool, actor, cardId: string) {
  return (await activeCard(pool, actor, cardId)).version
}

function errorStatus(error) {
  if (error?.code === 'MODEL_INVALID_RESULT') return 'invalid'
  if (error?.code === 'MODEL_CANCELLED') return 'cancelled'
  return 'failed'
}
function checkSignal(signal: AbortSignal, cardId: string) {
  if (!(signal instanceof AbortSignal)) throw new TypeError('任务卡运行必须提供取消信号')
  if (signal.aborted) throw modelFailure(signal.reason?.name === 'TimeoutError' ? 'MODEL_TIMEOUT' : 'MODEL_CANCELLED', 'start:' + cardId)
}

async function recordRun(pool, actor, card, stage: string, input: Execution, audit) {
  const { subject, operationId } = input
  await pool.query(
    'INSERT INTO desk_ai_runs(team_id,id,card_id,card_version,code_revision,stage,params,actor_id,call_id,model_label,' +
    'subject_kind,subject_id,operation_id,evidence,input,output,status,error_code,retried,truncated,duration_ms) ' +
    'VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10,$11,$12,$13,$14::jsonb,$15::jsonb,$16::jsonb,$17,$18,$19,$20,$21)',
    [actor.teamId, audit.id, card.id, audit.version, card.revision, stage, JSON.stringify(audit.params), actor.id,
      audit.callId ?? null, audit.model, subject?.kind ?? '', subject?.id ?? '', operationId ?? null,
      JSON.stringify(audit.evidence), JSON.stringify(audit.input), audit.output === undefined ? null : JSON.stringify(audit.output),
      audit.status, audit.errorCode ?? null, audit.retried, audit.truncated, Date.now() - audit.started])
  if (operationId) await appendOperationRun(pool, actor, operationId, audit.id)
}

function details(card, stage: string, active, evidence: Evidence[]) {
  return { id: randomUUID(), started: Date.now(), version: active.version, params: cardParameters(card, stage, null),
    model: '', callId: undefined, input: undefined, output: undefined, status: 'failed',
    errorCode: undefined, retried: false, truncated: false, evidence: evidencePointers(evidence) }
}

type Reply = { text: string, finish?: string }
type Limits = { maxTokens: number, timeoutMs: number }

type Verdict = { ok: boolean, reason?: string, value?: any }

/**
 * Up to two model calls until one returns a whole JSON object that passes `accept`. A cut-off reply is retried with
 * the largest budget, because reasoning models spend output tokens on thinking before they write the answer; a reply
 * that parses but breaks the format rules is retried once with that note. `verdict` is null when nothing parsed.
 */
export async function askForJson(user: string, params: Limits, maxOutput: number | null,
  call: (prompt: string, limits: Limits) => Promise<Reply>, accept: (value: any) => Verdict) {
  let verdict: Verdict | null = null, retried = false, truncated = false, note = ''
  const limits = { maxTokens: params.maxTokens, timeoutMs: params.timeoutMs }
  for (let attempt = 0; attempt < 2; attempt++) {
    const reply = await call(user + note, { ...limits })
    truncated ||= reply.finish === 'length'
    const value = reply.finish === 'length' ? null : strictJson(reply.text)
    verdict = value ? accept(value) : null
    if (verdict?.ok) break
    if (attempt === 0) retried = true
    if (verdict) note = '\n上次结果没有通过检查，请逐条对照格式中的规则重写，只返回 JSON。'
    else if (reply.finish === 'length') {
      limits.maxTokens = Math.max(limits.maxTokens, Math.min(maxOutput ?? tiers.large.maxTokens, tiers.large.maxTokens))
      limits.timeoutMs = Math.max(limits.timeoutMs, tiers.large.timeoutMs)
      note = '\n上次输出被截断，请精简表述，只返回 JSON。'
    } else note = '\n上次输出不是合法 JSON，请只返回 JSON。'
  }
  return { verdict, retried, truncated }
}

/** Evidence numbers, the card's own shape rules, then the calling feature's rules; `reason` names the first that failed. */
function acceptReply(card, stage: string, value, context, validate?: Input['validate']) {
  if (!card.fieldEvidence?.includes(stage) && !checkEvidenceRefs(value, context.evidence)) return { ok: false, reason: 'evidence' }
  const shape = card.validate(stage, value, context)
  if (!shape?.ok) return { ok: false, reason: 'card' }
  const checked = validate ? validate(shape.value, context) : shape
  return checked?.ok ? { ok: true, value: checked.value } : { ok: false, reason: 'feature' }
}

/**
 * Test hook: each observer sees every text run's prompts and acceptance check, so a harness can ask a real model
 * the same question. Production registers none.
 */
export const textObservers = new Set<(run: { cardId: string, stage: string, system: string, user: string,
  params: Limits, accept: (value: any) => { ok: boolean, reason?: string, value?: any } }) => void>()

async function runText(pool, actor, card, stage, active, input: Input, selected?) {
  const audit = details(card, stage, active, input.evidence)
  const system = [commonRules, active.instructions, '禁止：' + active.prohibitions,
    '只返回下面格式的 JSON，不要加任何说明：' + card.output[stage]].join('\n')
  const user = '资料：' + evidenceBlock(input.evidence) + '\n参数：' + JSON.stringify(input.payload ?? {})
  audit.input = { system, user }
  try {
    checkSignal(input.signal, card.id)
    const model = selected ?? await personalModel(pool, actor)
    audit.params = cardParameters(card, stage, model.capabilities.maxOutput)
    const images = card.vision !== 'none' && model.capabilities.vision ? input.images ?? [] : []
    if (card.vision === 'required' && !images.length) throw modelFailure('MODEL_CONFIG', 'vision:' + card.id)
    const context = { evidence: input.evidence, payload: input.payload }
    const accept = (value) => acceptReply(card, stage, value, context, input.validate)
    if (!images.length)
      for (const observe of textObservers) observe({ cardId: card.id, stage, system, user, accept,
        params: cardParameters(card, stage, null) })
    const reply = await askForJson(user, audit.params, model.capabilities.maxOutput, async (prompt, limits) => {
      useModelAttempt(actor.teamId, input.operationId)
      await input.onInvoke?.()
      const answer = await model.call(images.length ? 'vision' : 'text',
        { prompts: { system, user: prompt, limits }, images }, input.signal)
      audit.callId = answer.callId
      audit.model = answer.model
      audit.output = answer.text
      return answer
    }, accept)
    audit.retried = reply.retried
    audit.truncated = reply.truncated
    if (!reply.verdict) throw modelFailure('MODEL_INVALID_RESULT', 'parse:' + card.id, audit.id)
    if (!reply.verdict.ok) throw modelFailure('MODEL_INVALID_RESULT', 'validate:' + card.id, audit.id)
    audit.status = 'ok'
    return { value: reply.verdict.value, run: { id: audit.id, cardVersion: active.version,
      codeRevision: card.revision, model: audit.model, params: audit.params } }
  } catch (error: any) {
    audit.status = errorStatus(error)
    audit.errorCode = isModelFailure(error) ? error.code : 'TASK_FAILED'
    throw error
  } finally {
    await recordRun(pool, actor, card, stage, input, audit)
  }
}

function sectionsFor(card, stage, payload, available: number) {
  const rule = card.split
  if (!rule || rule.stage !== stage) return []
  if (rule.unit === 'pages') {
    const pages = payload?.pages
    if (!Number.isSafeInteger(pages) || pages < 2 || (pages <= rule.threshold && available >= tiers.large.maxTokens))
      return []
    const batch = available >= tiers.large.maxTokens ? rule.batch : Math.max(1, Math.floor(rule.batch * available / tiers.large.maxTokens))
    return Array.from({ length: Math.ceil(pages / batch) }, (_, index) =>
      ({ fromPage: index * batch + 1, toPage: Math.min(pages, (index + 1) * batch) }))
  }
  const outline = payload?.outline
  if (!Array.isArray(outline) || outline.length < 2 ||
      (available >= tiers.large.maxTokens && !(payload.length > rule.threshold))) return []
  return outline.map((heading, index) => ({ heading, index: index + 1, total: outline.length }))
}

export async function runTask(pool, actor, cardId: string, stage: string, input: Input) {
  const card = definitionOf(cardId)
  if (!Object.hasOwn(card.output, stage) || stage === 'image' || card.package)
    throw new TypeError('任务卡不支持这个执行阶段')
  const active = await activeCard(pool, actor, cardId)
  if (card.split?.stage === stage && !input.signal.aborted) {
    let model
    try { model = await personalModel(pool, actor) }
    catch (error) {
      if (!isModelFailure(error)) throw error
      return runText(pool, actor, card, stage, active, input)
    }
    const sections = sectionsFor(card, stage, input.payload, model.capabilities.maxOutput ?? tiers.medium.maxTokens)
    if (sections.length > 1) {
      const results = []
      for (const section of sections) {
        results.push(await runText(pool, actor, card, stage, active, { ...input,
          payload: { ...input.payload, section } }, model))
      }
      const runs = results.map(result => result.run)
      const value = card.split.unit === 'pages'
        ? { slides: results.flatMap(result => result.value.slides) }
        : { text: results.map(result => result.value.text).join('\n\n') }
      return { value, run: { ...runs[0], parts: runs.map(item => item.id) } }
    }
    return runText(pool, actor, card, stage, active, input, model)
  }
  return runText(pool, actor, card, stage, active, input)
}

export async function runImage(pool, actor, input: Execution & {
  cardId?: 'T6', prompt: string, save?: (image: ReturnType<typeof imageBuffer>, runId: string) => Promise<string>
}) {
  const card = definitionOf(input.cardId ?? 'T6'), stage = 'image'
  const active = await activeCard(pool, actor, card.id)
  const audit = details(card, stage, active, [])
  const prompt = input.prompt
  audit.input = { prompt }
  try {
    checkSignal(input.signal, card.id)
    const model = await personalModel(pool, actor)
    useModelAttempt(actor.teamId, input.operationId)
    const response = await model.call('image', { prompt, limits: { timeoutMs: audit.params.timeoutMs } }, input.signal)
    audit.callId = response.callId
    audit.model = response.model
    let image
    try { image = imageBuffer(Buffer.from(response.base64, 'base64')) }
    catch { throw modelFailure('MODEL_INVALID_RESULT', 'decode-image:' + card.id, audit.id) }
    const fileId = input.save ? await input.save(image, audit.id) : null
    audit.output = { fileId }
    audit.status = 'ok'
    return { image, run: { id: audit.id, cardVersion: active.version, codeRevision: card.revision,
      model: audit.model, params: audit.params } }
  } catch (error: any) {
    audit.status = errorStatus(error)
    audit.errorCode = isModelFailure(error) ? error.code : 'TASK_FAILED'
    throw error
  } finally {
    await recordRun(pool, actor, card, stage, input, audit)
  }
}
