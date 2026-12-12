import { materialCategory, materialFieldDefinitions, materialLink, materialProblem, materialState,
  materialTemplates, validMaterialField, editableTemplateFile } from '../src/material-library.js'
import { productFormats } from '../src/capability-rules.js'
import { failure } from './auth.ts'
import { capabilitySetting } from './team-settings.ts'
import { checkVersion, createMaterialRecord, find, toRecord, transaction, writeCoreVersion } from './core.ts'
import { canUseFile } from './files.ts'
import { retainedDraft } from './material-references.ts'
import { canReadMaterialVersion } from './visibility.ts'

const prefix = '/v1/teams/:teamId/materials'
const q2 = '这条素材的素材卡还没填完，暂时不能加入你的素材库。请提醒作者补全后再试。'
const cardKeys = ['state', 'aiRunId', 'formats', 'scenes', 'channels', 'sceneNote', 'notFor', 'defaultUsage', 'source', 'fields', 'pending']
const object = value => value && typeof value === 'object' && !Array.isArray(value)
const stringOf = (value, size) => typeof value === 'string' && value.length <= size
export const cardFailure = (field: string, message: string) => Object.assign(failure(422, message), { field })

async function settings(tx, actor) {
  return { sceneTags: (await capabilitySetting(tx, actor.teamId, 'sceneTags')).value }
}

export async function checkMaterialCard(tx, actor, input, data, { previous = undefined, collecting = false, gate = true } = {}) {
  const kind = materialCategory(input.kind)
  if (!Object.hasOwn(materialTemplates, kind)) throw cardFailure('kind', '请选择素材类型')
  if (!stringOf(input.title, 1500) || !input.title.trim()) throw cardFailure('title', '请填写 1500 字以内的素材名称')
  if (input.body !== undefined && !stringOf(input.body, 24000)) throw cardFailure('body', '正文不能超过 24000 字')
  for (const [field, size] of [['summary', 2500], ['trial', 6000], ['materialUrl', 4096]] as const)
    if (data[field] !== undefined && !stringOf(data[field], size)) throw cardFailure(field, '格式或长度有误')
  if (data.untested === undefined) data.untested = true
  if (typeof data.untested !== 'boolean') throw cardFailure('untested', '请选择亲测状态')

  const card = data.card ?? {}
  if (Object.keys(card).some(key => !cardKeys.includes(key))) throw cardFailure('card', '素材卡字段无效')
  for (const key of ['formats', 'scenes', 'channels', 'pending']) {
    if (card[key] !== undefined && (!Array.isArray(card[key]) || card[key].length > 20 ||
        card[key].some(value => !stringOf(value, 120)))) throw cardFailure(key, '请选择有效的选项，最多 20 项')
    if (card[key]) card[key] = [...new Set(card[key])]
  }
  if (card.formats?.some(key => !Object.hasOwn(productFormats, key))) throw cardFailure('formats', '成品类型无效')
  for (const field of ['sceneNote', 'notFor', 'defaultUsage'])
    if (card[field] !== undefined && !stringOf(card[field], 12000)) throw cardFailure(field, '格式或长度有误')
  if (card.source !== undefined && (!object(card.source) ||
      Object.entries(card.source).some(([key, value]) => !['origin', 'url', 'license', 'commercial'].includes(key) ||
        !stringOf(value, key === 'url' ? 4096 : 12000))))
    throw cardFailure('source', '来源字段格式无效')
  const definitions = materialFieldDefinitions[kind]
  if (card.fields !== undefined && !object(card.fields)) throw cardFailure('fields', '专属字段格式无效')
  for (const [field, value] of Object.entries(card.fields ?? {})) {
    if (!Object.hasOwn(definitions, field) || (!definitions[field].generated && !validMaterialField(value, definitions[field])))
      throw cardFailure('fields.' + field, '专属字段格式或长度有误')
  }

  const ids = (data.attachments ?? []).map(file => typeof file === 'string' ? file : file.id)
  const existingFiles = new Set((previous?.data?.attachments ?? []).map(file => typeof file === 'string' ? file : file.id))
  const rows = ids.length ? (await tx.query(
    "SELECT id,name,mime AS type,size FROM desk_files WHERE team_id=$1 AND id=ANY($2::text[]) AND state='ready' ORDER BY id FOR SHARE",
    [actor.teamId, ids]
  )).rows : []
  for (const id of [...new Set(ids)].sort()) {
    if (!existingFiles.has(id) && !await canUseFile(tx, actor.teamId, actor.id, id, {materialReference:true}))
      throw failure(403, '附件不可用')
  }
  const byId = new Map(rows.map(file => [file.id, { ...file, size: Number(file.size) }]))
  data.attachments = ids.map(id => byId.get(id))
  if (data.attachments.some(file => !file)) throw failure(403, '附件不可用')
  if (kind === 'template') {
    card.fields ??= {}
    card.fields.linkOnly = !editableTemplateFile(data.attachments) && Boolean(materialLink(data.materialUrl))
  }
  data.card = card

  if (gate) {
    const currentSettings = await settings(tx, actor)
    const problem = materialProblem({ kind, title: input.title, body: input.body,
      url: data.materialUrl || (collecting ? data.source?.url : '') || '', files: data.attachments, summary: data.summary,
      card, untested: data.untested },
    { ...currentSettings, previousTags: previous?.data?.card?.state === 'draft' ? undefined
      : previous?.data?.card ?? (collecting ? card : undefined) })
    if (problem) {
      if (collecting) throw failure(422, q2)
      throw cardFailure(problem.field, problem.message)
    }
  }
  const url = materialLink(data.materialUrl)
  if (url) data.materialUrl = url
}

export async function checkMaterialDuplicate(tx, actor, id, kind, url, allowDuplicate) {
  if (!['skill', 'plugin'].includes(kind) || !url) return
  // Serialize both publishing entry points, including writes by different authors.
  await tx.query('SELECT id FROM teams WHERE id=$1 FOR UPDATE', [actor.teamId])
  if (allowDuplicate === true) return
  const { rows: [duplicate] } = await tx.query(
    "SELECT id,title,author_id AS \"authorId\" FROM desk_records WHERE team_id=$1 AND kind='material' " +
    "AND archived_at IS NULL AND id<>$2 AND coalesce(data#>>'{card,state}','published')='published' " +
    "AND split_part(coalesce(nullif(data->>'materialUrl',''),data#>>'{source,url}'),'#',1)=$3 ORDER BY created_at,id LIMIT 1",
    [actor.teamId, id, url.split('#')[0]]
  )
  if (duplicate) throw Object.assign(failure(409, '团队已有相同获取入口的素材'), { code: 'DUPLICATE_ENTRY', duplicate })
}

export async function materialViews(tx, actor, records) {
  if (!records.length) return []
  const currentSettings = await settings(tx, actor)
  const { rows } = await tx.query(
    'SELECT material_id,flag,material_version,raised_at FROM desk_material_flags ' +
    'WHERE team_id=$1 AND material_id=ANY($2::text[]) AND cleared_at IS NULL ORDER BY flag',
    [actor.teamId, records.map(record => record.id)]
  )
  const flags = new Map()
  for (const row of rows) {
    if (!flags.has(row.material_id)) flags.set(row.material_id, [])
    flags.get(row.material_id).push({ flag: row.flag, version: row.material_version, raisedAt: row.raised_at })
  }
  return records.map(record => ({
    ...record, state: materialState(record, currentSettings), flags: flags.get(record.id) ?? []
  }))
}

export async function publishedMaterialFields(tx, actor, row, input) {
  const data = row.data
  await checkMaterialCard(tx, actor, { kind: row.subtype, title: row.title, body: row.body }, data, { previous: row })
  await checkMaterialDuplicate(tx, actor, row.id, row.subtype, data.materialUrl, input.allowDuplicate)
  data.card.state = 'published'
  const args = [actor.teamId, row.id, actor.id]
  const activity = await tx.query("SELECT 1 FROM desk_activity WHERE team_id=$1 AND source_id=$2 AND metric='materials'", args.slice(0, 2))
  const fresh = !activity.rowCount
  const { rows: [updated] } = await tx.query(
    "UPDATE desk_records SET data=$4::jsonb,version=version+1,modified_at=now()," +
    "first_published_at=CASE WHEN $5 THEN coalesce(first_published_at,now()) ELSE first_published_at END " +
    "WHERE team_id=$1 AND id=$2 AND author_id=$3 AND version=$6 RETURNING *",
    [...args, JSON.stringify(data), fresh, row.version]
  )
  if (!updated) throw failure(409, '其他操作已更新记录，请刷新后重试')
  if (fresh) await tx.query(
    "INSERT INTO desk_activity(team_id,metric,source_id,owner_id,actor_id,origin,happened_at) VALUES($1,'materials',$2,$3,$3,$4,$5)",
    [...args, data.ideaSource ? 'idea' : 'original', updated.first_published_at]
  )
  await tx.query(
    'UPDATE desk_candidate_facts SET published_at=$3 WHERE team_id=$1 AND draft_id=$2 AND published_at IS NULL',
    [actor.teamId, row.id, updated.first_published_at]
  )
  await tx.query(
    "UPDATE desk_material_flags SET cleared_at=now(),clear_reason='new-version' WHERE team_id=$1 AND material_id=$2 AND cleared_at IS NULL",
    args.slice(0, 2)
  )
  const saved = await writeCoreVersion(tx, updated)
  return (await materialViews(tx, actor, [saved]))[0]
}

export function registerMaterialCard(app, pool) {
  app.post(prefix + '/drafts', req => transaction(pool, req, true,
    (tx, actor) => createMaterialRecord(tx, actor, req.body ?? {}, true)))
  app.post(prefix + '/:id/publish', req => transaction(pool, req, true, async (tx, actor) => {
    const row = await find(tx, actor, 'material', req.params.id, { lock: true })
    checkVersion(req.body?.version, row)
    return publishedMaterialFields(tx, actor, row, req.body)
  }))
  // 下架／重新上架。只对发布过的素材，作者或管理员可操作。下架后素材库、推荐和新作品的选择里不再出现，
  // 已经用过它的成品仍按当时的版本回查。下架不产生新版本，以免影响评价与旧成品对版本的引用。
  app.post(prefix + '/:id/archive', req => transaction(pool, req, true, async (tx, actor) => {
    const { rows: [row] } = await tx.query(
      "SELECT * FROM desk_records WHERE team_id=$1 AND id=$2 AND kind='material' FOR UPDATE", [actor.teamId, req.params.id])
    const admin = actor.role === 'admin'
    if (!row || (row.author_id !== actor.id && !admin) || !canReadMaterialVersion(actor, row, row))
      throw failure(404, '记录不存在或不可见')
    if (row.data.preset) throw failure(403, '内置素材不能下架')
    checkVersion(req.body?.version, row)
    const archived = req.body?.archived
    if (typeof archived !== 'boolean') throw failure(422, '请选择下架或重新上架')
    if (!row.first_published_at) throw failure(409, '还没发布的草稿请直接删除')
    if (Boolean(row.archived_at) === archived) return (await materialViews(tx, actor, [toRecord(row)]))[0]
    const { rows: [saved] } = await tx.query(
      'UPDATE desk_records SET archived_at=CASE WHEN $3 THEN now() ELSE NULL END WHERE team_id=$1 AND id=$2 RETURNING *',
      [actor.teamId, row.id, archived])
    return (await materialViews(tx, actor, [toRecord(saved)]))[0]
  }))
  // 删除从未发布、也没有被别处引用的草稿；与定期清理过期草稿用同一套引用检查。删除后不可恢复。
  app.post(prefix + '/:id/discard', req => transaction(pool, req, true, async (tx, actor) => {
    const row = await find(tx, actor, 'material', req.params.id, { lock: true })
    checkVersion(req.body?.version, row)
    if (row.first_published_at || row.data.card?.state !== 'draft') throw failure(409, '发布过的素材不能删除，可以下架')
    const { rows: [{ used }] } = await tx.query(
      'SELECT ' + retainedDraft + ' AS used FROM desk_records r WHERE team_id=$1 AND id=$2', [actor.teamId, row.id])
    if (used) throw failure(409, '这张草稿已被其他记录引用，暂时不能删除')
    await tx.query('DELETE FROM desk_versions WHERE team_id=$1 AND id=$2', [actor.teamId, row.id])
    await tx.query('DELETE FROM desk_records WHERE team_id=$1 AND id=$2', [actor.teamId, row.id])
    await tx.query('UPDATE desk_undo SET consumed=true WHERE team_id=$1 AND target=$2', [actor.teamId, row.id])
    return { id: row.id, deleted: true }
  }))
  app.post(prefix + '/:id/flags/clear', req => transaction(pool, req, true, async (tx, actor) => {
    const row = await find(tx, actor, 'material', req.params.id, { lock: true })
    checkVersion(req.body?.version, row)
    const flag = req.body.flag
    if (!['stale', 'broken'].includes(flag)) throw failure(422, '标记无效')
    await tx.query(
      "UPDATE desk_material_flags SET cleared_at=now(),clear_reason='author-confirmed' " +
      "WHERE team_id=$1 AND material_id=$2 AND flag=$3 AND cleared_at IS NULL", [actor.teamId, row.id, flag]
    )
    return (await materialViews(tx, actor, [toRecord(row)]))[0]
  }))
}

export async function materialMayEditIncomplete(tx, actor, record) {
  return materialState(record, await settings(tx, actor)) !== 'published'
}

export async function attachMaterialProgramFields(tx, actor, row, data, assistIds = []) {
  if (!Array.isArray(assistIds) || assistIds.length > 20 || assistIds.some(id => !stringOf(id, 100)))
    throw failure(422, '辅助填写回执无效')
  const fields = data.card?.fields
  if (!fields) return
  const ids = files => (files ?? []).map(file => typeof file === 'string' ? file : file.id)
  const attached = JSON.stringify(ids(data.attachments))
  if (attached !== JSON.stringify(ids(row.data.attachments))) delete fields.specs
  if (fields.skillBody !== row.data.card?.fields?.skillBody || data.materialUrl !== row.data.materialUrl) delete fields.skillSource
  if (!assistIds.length) return
  const { rows } = await tx.query(
    "SELECT result FROM desk_operations WHERE team_id=$1 AND subject_id=$2 AND owner_id=$3 AND " +
    "status='done' AND kind='material-assist' AND id=ANY($4::text[]) ORDER BY array_position($4::text[],id)",
    [actor.teamId, row.id, actor.id, assistIds]
  )
  if (rows.length !== new Set(assistIds).size || rows.some(({result}) => result.version !== row.version))
    throw failure(409, '辅助填写对应的版本已变化，请重新运行')
  for (const {result} of rows) {
    if (result.program?.specs && JSON.stringify(ids(result.fileSpecs)) === attached) fields.specs = result.program.specs
    if (result.program?.skillSource && fields.skillBody === result.fields['fields.skillBody'] &&
        data.materialUrl === row.data.materialUrl) fields.skillSource = result.program.skillSource
  }
}
