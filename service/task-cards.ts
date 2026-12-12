import { taskById, taskCards } from '../src/ai-tasks/index.js'
import { failure } from './auth.ts'
import { transaction } from './core.ts'

const endpoint = '/v1/teams/:teamId/task-cards'

export function definitionOf(cardId: string) {
  const definition = taskById.get(cardId)
  if (!definition) throw failure(404, '任务卡不存在')
  return definition
}

/** Work inside the caller's transaction when locking or allocating a version. */
export async function ensureCardInitialized(db, teamId: string, cardId: string, lock = false) {
  const definition = definitionOf(cardId)
  const args = [teamId, cardId]
  const select = () => db.query(
    'SELECT a.version,a.revision,v.instructions,v.prohibitions FROM desk_task_card_active a ' +
    'JOIN desk_task_card_versions v USING (team_id,card_id,version) WHERE a.team_id=$1 AND a.card_id=$2' +
    (lock ? ' FOR UPDATE OF a' : ''), args)
  const { rows: [existing] } = await select()
  if (existing) return existing
  await db.query(
    "INSERT INTO desk_task_card_versions(team_id,card_id,version,instructions,prohibitions,source,created_by) " +
    "VALUES($1,$2,1,$3,$4,'code','') ON CONFLICT DO NOTHING",
    [...args, definition.instructions, definition.prohibitions])
  const { rowCount } = await db.query(
    "INSERT INTO desk_task_card_active(team_id,card_id,version,updated_by) VALUES($1,$2,1,'') ON CONFLICT DO NOTHING",
    args)
  if (rowCount) await db.query(
    "INSERT INTO desk_task_card_activations(team_id,card_id,revision,to_version,actor_id) VALUES($1,$2,1,1,'') ON CONFLICT DO NOTHING",
    args)
  return (await select()).rows[0]
}

function text(value: unknown, name: string, max: number, required = true) {
  if (typeof value !== 'string' || (required && !value.trim()) || value.length > max)
    throw failure(422, name + '长度无效')
  return value.trim()
}

export async function createCardVersion(tx, actor, cardId: string, input,
  proposalId?: string) {
  await ensureCardInitialized(tx, actor.teamId, cardId, true)
  const { rows: [row] } = await tx.query(
    'SELECT max(version)+1 AS version FROM desk_task_card_versions WHERE team_id=$1 AND card_id=$2',
    [actor.teamId, cardId])
  const instructions = text(input.instructions, 'AI 指令', 8000)
  const prohibitions = text(input.prohibitions, '禁止事项', 8000)
  const reason = text(input.reason ?? '', '修改理由', 2000, false)
  await tx.query(
    'INSERT INTO desk_task_card_versions(team_id,card_id,version,instructions,prohibitions,source,proposal_id,reason,created_by)' +
    ' VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)',
    [actor.teamId, cardId, row.version, instructions, prohibitions, proposalId ? 'proposal' : 'admin',
      proposalId ?? null, reason, actor.id])
  return { version: row.version }
}

function ensureAdmin(actor) {
  if (actor.role !== 'admin') throw failure(403, '仅管理员可修改任务卡')
}

export async function activateCardVersion(tx,actor,cardId,version,expectedRevision,markProposal=true) {
  ensureAdmin(actor)
  if (!Number.isSafeInteger(version)||version<1) throw failure(422,'任务卡版本无效')
  const active=await ensureCardInitialized(tx,actor.teamId,cardId,true)
  if (expectedRevision!==active.revision) throw failure(409,'生效版本已更改，请刷新后再试')
  const args=[actor.teamId,cardId,version]
  const {rows:[target]}=await tx.query(
    'SELECT proposal_id FROM desk_task_card_versions WHERE team_id=$1 AND card_id=$2 AND version=$3',args)
  if (!target) throw failure(404,'任务卡版本不存在')
  const revision=active.revision+1
  await tx.query('UPDATE desk_task_card_active SET version=$3,revision=$4,updated_by=$5,updated_at=now() WHERE team_id=$1 AND card_id=$2',
    [...args,revision,actor.id])
  await tx.query('INSERT INTO desk_task_card_activations(team_id,card_id,revision,from_version,to_version,actor_id,proposal_id) '+
    'VALUES($1,$2,$3,$4,$5,$6,$7)',[actor.teamId,cardId,revision,active.version,version,actor.id,target.proposal_id])
  if (markProposal&&target.proposal_id) await tx.query(
    "UPDATE desk_proposals SET status='applied',version=version+1,applied_at=now(),"+
    "applied=coalesce(applied,'{}'::jsonb)||jsonb_build_object('activatedRevision',$3::integer,'priorVersion',$4::integer) "+
    "WHERE team_id=$1 AND id=$2 AND status='candidate-ready' AND (applied->>'candidateVersion')::integer=$5",
    [actor.teamId,target.proposal_id,revision,active.version,version])
  return {version,revision}
}
const describe = (definition, active) => ({ id: definition.id, name: definition.name,
  tier: definition.tier, stageTier: definition.stageTier ?? {}, version: active.version,
  revision: active.revision, codeRevision: definition.revision, fallback: definition.fallback })

export function registerTaskCards(app, pool) {
  app.get(endpoint, req => transaction(pool, req, false, async (tx, actor) => {
    // Stable order prevents concurrent first-time reads from initializing in different orders.
    const active = []
    for (const definition of taskCards)
      active.push(describe(definition, await ensureCardInitialized(tx, actor.teamId, definition.id)))
    const { rows: versions } = await tx.query(
      'SELECT card_id,count(*)::integer AS count FROM desk_task_card_versions WHERE team_id=$1 GROUP BY card_id',
      [actor.teamId])
    const { rows: stats } = await tx.query(
      "SELECT card_id,card_version AS version,count(*)::integer AS runs,count(*) FILTER (WHERE status='ok')::integer AS succeeded " +
      "FROM desk_ai_runs WHERE team_id=$1 AND created_at>=now()-interval '30 days' GROUP BY card_id,card_version",
      [actor.teamId])
    return { items: active.map(card => ({
      ...card, versions: versions.find(value => value.card_id === card.id)?.count ?? 1,
      stats: stats.filter(value => value.card_id === card.id)
        .map(({ version, runs, succeeded }) => ({ version, runs, successRate: succeeded / runs }))
    })) }
  }))
  app.get(endpoint + '/:cardId', req => transaction(pool, req, false, async (tx, actor) => {
    const definition = definitionOf(req.params.cardId)
    const active = await ensureCardInitialized(tx, actor.teamId, definition.id)
    const args = [actor.teamId, definition.id]
    const { rows: versions } = await tx.query(
      'SELECT version,instructions,prohibitions,source,proposal_id AS "proposalId",reason,' +
      'created_by AS "createdBy",created_at AS "createdAt" FROM desk_task_card_versions ' +
      'WHERE team_id=$1 AND card_id=$2 ORDER BY version DESC', args)
    const { rows: activations } = await tx.query(
      'SELECT revision,from_version AS "fromVersion",to_version AS "toVersion",actor_id AS "actorId",' +
      'proposal_id AS "proposalId",created_at AS "createdAt" FROM desk_task_card_activations ' +
      'WHERE team_id=$1 AND card_id=$2 ORDER BY revision DESC', args)
    return { ...describe(definition, active), input: definition.input, output: definition.output, versions, activations }
  }))
  app.post(endpoint + '/:cardId/versions', req => transaction(pool, req, true, async (tx, actor) => {
    ensureAdmin(actor)
    const body = req.body ?? {}
    if (Object.keys(body).some(key => !['instructions', 'prohibitions', 'reason'].includes(key)))
      throw failure(422, '仅可修改 AI 指令和禁止事项')
    return createCardVersion(tx, actor, req.params.cardId, body)
  }))
  app.post(endpoint + '/:cardId/activate', req => transaction(pool, req, true, async (tx, actor) => {
    ensureAdmin(actor)
    const cardId = req.params.cardId
    const { version, expectedRevision } = req.body ?? {}
    await tx.query('SELECT id FROM teams WHERE id=$1 FOR UPDATE',[actor.teamId])
    return activateCardVersion(tx,actor,cardId,version,expectedRevision)
  }))
}
