import { createHash, randomUUID } from 'node:crypto'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { lockedMemberRole } from './auth.ts'
import { STYLE_PRESETS } from '../src/style-presets.js'
import { canUseFile, discardStagedFile, saveFile } from './files.ts'
import { legacyFileKinds } from '../src/material-library.js'
import { updateIdeaCopyFeed } from './idea-feed.ts'
import { canReadMaterialVersion, canSeeRestricted, visibleMaterialVersionSql } from './visibility.ts'
import { attachMaterialProgramFields, checkMaterialCard, checkMaterialDuplicate, materialMayEditIncomplete, materialViews } from './material-card.ts'
import { activePublishedLinks } from './post-views.ts'
import type { FastifyInstance } from 'fastify'
import type { Pool, PoolClient } from 'pg'

type Actor = { teamId: string; id: string; role?: string }
type EntityKind = 'idea' | 'material' | 'draft' | 'artifact' | 'style'
type Input = Record<string, any>
const prefix = '/v1/teams/:teamId'
const resources: Record<string, EntityKind> = {
  ideas: 'idea',
  materials: 'material',
  drafts: 'draft',
  artifacts: 'artifact',
  styles: 'style'
}
const defaults = {
  idea: 'note',
  material: 'prompt',
  draft: 'article',
  artifact: 'article',
  style: 'custom'
}
const fixedData = [
  'capture',
  'materialTemplate',
  'making',
  'handoff',
  'ideaSource',
  'reviewSource',
  'source',
  'origin',
  'rootIdeaId',
  'idea',
  'draft',
  'preset',
  'styleVersion',
  'styleSnapshot',
  'production',
  'aiArticle',
  'reviewedFields'
]

function reject(statusCode: number, message: string): never {
  throw Object.assign(new Error(message), { statusCode })
}

function object(value: unknown, name: string): Input {
  if (value === undefined) return {}
  if (!value || typeof value !== 'object' || Array.isArray(value)) reject(400, name + ' 必须是对象')
  return value as Input
}

function stringField(value: unknown, name: string, fallback = ''): string {
  if (value === undefined) return fallback
  if (typeof value !== 'string') reject(400, name + ' 必须是文本')
  return value
}

function labels(value: any, fallback: string[] = []) {
  if (value === undefined) return fallback
  if (!Array.isArray(value) || value.some((t) => typeof t !== 'string'))
    reject(400, '标签必须是文本列表')
  return [...new Set(value.map((t) => t.trim()).filter(Boolean))]
}

export function toRecord(r: Input) {
  return {
    id: r.id,
    teamId: r.team_id,
    entityType: r.kind,
    authorId: r.author_id,
    title: r.title,
    body: r.body,
    tags: r.tags,
    kind: r.subtype,
    version: r.version,
    ...(r.archived_at && {archivedAt:r.archived_at}),
    data: r.data,
    firstPublishedAt: r.first_published_at,
    modifiedAt: r.modified_at,
    createdAt: r.created_at
  }
}

export async function artifactLikes(db,teamId,id) {
  const {rows}=await db.query("SELECT l.user_id AS id,coalesce(nullif(m.display_name,''),l.user_id) AS name " +
    "FROM desk_artifact_likes l LEFT JOIN team_members m ON m.team_id=l.team_id AND m.user_id=l.user_id " +
    "WHERE l.team_id=$1 AND l.artifact_id=$2 ORDER BY l.created_at,l.user_id",[teamId,id])
  return {likeCount:rows.length,likers:rows}
}

// Early WeCom imports saved only the file IDs. Resolve those references for
// display without changing the original card, copy lineage or version snapshots.
async function ideaAttachments(tx: PoolClient, teamId: string, records: Input[]) {
  const missing = new Set<string>()
  for (const record of records) {
    if (record.entityType !== 'idea' || !Array.isArray(record.data?.attachments)) continue
    for (const file of record.data.attachments) {
      if (typeof file === 'string') missing.add(file)
      else if (typeof file?.id === 'string' && !file.type) missing.add(file.id)
    }
  }
  if (!missing.size) return records
  const { rows } = await tx.query(
    "SELECT id,name,mime AS type,size FROM desk_files WHERE team_id=$1 AND state='ready' AND id=ANY($2::text[])",
    [teamId, [...missing]]
  )
  const descriptors = new Map(rows.map(file => [file.id, { ...file, size: Number(file.size) }]))
  return records.map(record => {
    if (record.entityType !== 'idea' || !Array.isArray(record.data?.attachments)) return record
    const attachments = record.data.attachments.map(file => {
      if (typeof file === 'string') return descriptors.get(file) || file
      if (file?.type || !descriptors.has(file?.id)) return file
      return { ...file, ...descriptors.get(file.id) }
    })
    return { ...record, data: { ...record.data, attachments } }
  })
}

export async function writeCoreVersion(tx: PoolClient, row: Input) {
  const record = toRecord(row)
  await tx.query('INSERT INTO desk_versions(team_id,id,version,snapshot) VALUES ($1,$2,$3,$4::jsonb)', [
    row.team_id,
    row.id,
    row.version,
    JSON.stringify(record)
  ])
  await updateIdeaCopyFeed(tx, record)
  return record
}

export async function insert(
  tx: PoolClient,
  actor: Actor,
  kind: EntityKind,
  input: Input,
  data: Input,
  id = randomUUID() as string,
  enqueueEnrichment = true,
  activityOrigin?: 'chat'
) {
  if (kind === 'material') {
    data.card ??= {}
    data.card.state ??= 'published'
    const collecting = Boolean(data.origin)
    await checkMaterialCard(tx, actor, input, data, { collecting, gate: data.card.state !== 'draft' })
    if (!collecting && data.card.state === 'published')
      await checkMaterialDuplicate(tx, actor, id, input.kind, data.materialUrl, input.allowDuplicate)
    data.materialTemplate = true
  }
  const body = stringField(input.body, '正文')
  const title =
    stringField(input.title, '标题').trim() ||
    Array.from(body.trim()).slice(0, 60).join('') ||
    (data.attachments?.length ? '附件' : '')
  if (!title) reject(400, '请填写标题、正文或上传附件')
  const result = await tx.query(
    `
    INSERT INTO desk_records(team_id,id,kind,author_id,title,body,tags,subtype,data,first_published_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,
      CASE WHEN $3='idea' OR ($3='material' AND $9::jsonb#>>'{card,state}'='published') THEN now() ELSE NULL END) RETURNING *`,
    [
      actor.teamId,
      id,
      kind,
      actor.id,
      title,
      body,
      labels(input.tags),
      stringField(input.kind, '类型', defaults[kind]),
      JSON.stringify(data)
    ]
  )
  const record = await writeCoreVersion(tx, result.rows[0])
  const createdMetric = { idea: 'ideas', material: 'materials', artifact: 'artifacts' }[kind]
  if (createdMetric && !(kind === 'artifact' && data.making && !data.making.returned) &&
      !(kind === 'material' && data.card.state === 'draft')) {
    const origin = activityOrigin ?? (data.origin ? 'copy' : data.ideaSource ? 'idea' : data.source?.type || 'original')
    await tx.query(
      'INSERT INTO desk_activity(team_id,metric,source_id,owner_id,actor_id,origin,happened_at) VALUES($1,$2,$3,$4,$4,$5,now())',
      [actor.teamId, createdMetric, id, actor.id, origin]
    )
  }
  if (kind === 'draft' && !record.data.making)
    await recordDraftActivity(tx, actor, record, input.manualSave === true)
  if (enqueueEnrichment && kind === 'idea') {
    await tx.query(
      `INSERT INTO generation_queue(id,team_id,owner_id,record_id,record_version,kind,status,options)
      VALUES($1,$2,$3,$4,$5,'enrich','queued','{}'::jsonb)`,
      [randomUUID(), actor.teamId, actor.id, id, record.version]
    )
  }
  return record
}

async function checkedData(tx: PoolClient, actor: Actor, supplied: unknown, existing: Input = {}) {
  const input = object(supplied, 'data')
  const card = Object.hasOwn(input, 'card') ? object(input.card, '素材卡') : undefined
  if (fixedData.some((k) => Object.hasOwn(input, k)) ||
      (card && (['state', 'aiRunId'].some(key => Object.hasOwn(card, key)) ||
        (card.fields && ['specs', 'linkOnly', 'skillSource'].some(key => Object.hasOwn(card.fields, key))))))
    reject(400, '来源和快照由服务端记录')
  if ('attachments' in input) {
    if (!Array.isArray(input.attachments)) reject(400, '附件须按顺序列出')
    const ids = input.attachments.map(file => typeof file === 'string' ? file : file?.id)
    if (ids.some(id => typeof id !== 'string')) reject(403, '附件不可用')
    const existingIds = new Set((existing.attachments ?? []).map(file => typeof file === 'string' ? file : file?.id))
    for (const id of [...new Set<string>(ids)].sort())
      if (!await canUseFile(tx, actor.teamId, actor.id, id, { lock: true, materialReference: !existingIds.has(id) }))
        reject(403, '附件不可用')
  }
  return { ...existing, ...input, ...(card && { card: { ...existing.card, ...card,
    ...(Object.hasOwn(card, 'fields') && { fields: { ...existing.card?.fields, ...object(card.fields, '专属字段') } }),
    ...(Object.hasOwn(card, 'source') && { source: { ...existing.card?.source, ...object(card.source, '来源字段') } })
  } }) }
}

export function createStyleRecord(tx: PoolClient, actor: Actor, style: Input) {
  return insert(tx, actor, 'style', { title: style.name, body: style.summary, kind: 'custom' }, style)
}

function hotSource(value: any, trusted = false) {
  if (!value) return undefined
  const item = object(value, '来源')
  if (['hot', 'review', 'web'].includes(item.type) && !trusted) reject(400, '请使用对应的灵感来源入口')
  if (!['hot', 'web', 'review', 'wecom', 'migration'].includes(item.type))
    reject(400, '来源类型无效')
  if (item.url && !/^https?:\/\//i.test(stringField(item.url, '来源网址'))) reject(400, '来源网址无效')
  return item
}

async function addPosition(tx: PoolClient, owner: Actor, id: string) {
  // Lock the owner's membership row so concurrent captures choose successive initial slots.
  await tx.query('SELECT user_id FROM team_members WHERE team_id=$1 AND user_id=$2 FOR UPDATE', [
    owner.teamId,
    owner.id
  ])
  const res = await tx.query(
    'SELECT count(*)::int AS n FROM desk_positions WHERE team_id=$1 AND owner_id=$2',
    [owner.teamId, owner.id]
  )
  const n = res.rows[0].n,
    scale = 1 + (n % 6) * 0.2
  const x = Math.round(Math.cos(n * 2.39996) * 580 * scale)
  const y = Math.round(Math.sin(n * 2.39996) * 340 * scale)
  await tx.query(
    'INSERT INTO desk_positions(team_id,owner_id,idea_id,x,y,r) VALUES ($1,$2,$3,$4,$5,$6)',
    [owner.teamId, owner.id, id, x, y, ((n % 5) - 2) * 1.2]
  )
}

export async function existingHotIdea(tx: PoolClient, actor: Actor, source: Input) {
  const result = await tx.query(
      `SELECT * FROM desk_records WHERE team_id=$1 AND author_id=$2 AND kind='idea'
       AND archived_at IS NULL AND data->'source'->>'type'='hot'
       AND ((nullif($3,'') IS NOT NULL AND split_part(data->'source'->>'url','#',1)=$3) OR
            (nullif($4,'') IS NOT NULL AND nullif($5,'') IS NOT NULL AND
             data->'source'->>'provider'=$4 AND data->'source'->>'id'=$5))
       ORDER BY created_at DESC,id DESC LIMIT 1`,
      [actor.teamId, actor.id, source.url || '', source.provider || '', String(source.id || '')]
    )
  return result.rows[0]
}

export const ideaActivityOrigin = (headers):'chat'|undefined => headers['x-desk-origin'] === 'work-chat' ? 'chat' : undefined

export async function createIdea(tx: PoolClient, actor: Actor, input: Input, {
  trustedSource = false, reviewSource = undefined, activityOrigin = undefined as 'chat'|undefined
} = {}) {
  const member = await tx.query(
    'SELECT 1 FROM team_members WHERE team_id=$1 AND user_id=$2 AND active FOR UPDATE',
    [actor.teamId, actor.id]
  )
  if (!member.rows.length) reject(403, '工作台访问权已撤回')
  const data = await checkedData(tx, actor, input.data)
  if (input.source) data.source = hotSource(input.source, trustedSource)
  if (reviewSource) data.reviewSource = reviewSource
  const created = await insert(tx, actor, 'idea', input, data, undefined, true, activityOrigin)
  await addPosition(tx, actor, created.id)
  return created
}

export async function createMaterialRecord(tx: PoolClient, actor: Actor, input: Input, draft = false) {
  if (Object.hasOwn(input, 'source') || Object.hasOwn(input, 'reviewSource')) reject(400, '请先存为灵感')
  const data = await checkedData(tx, actor, input.data)
  if (input.ideaSource) {
    const id = stringField(input.ideaSource.id, '来源灵感')
    const idea = await find(tx, actor, 'idea', id)
    const version = input.ideaSource.version
    if (!Number.isSafeInteger(version) || version < 1) reject(422, '来源灵感版本无效')
    const { rows } = await tx.query(
      'SELECT snapshot FROM desk_versions WHERE team_id=$1 AND id=$2 AND version=$3', [actor.teamId, id, version]
    )
    const source = rows[0]?.snapshot
    if (!source) reject(404, '来源灵感版本不可用')
    const permitted = new Set((source.data?.attachments || []).map(file => typeof file === 'string' ? file : file.id))
    if ((data.attachments || []).some(file => !permitted.has(typeof file === 'string' ? file : file.id)))
      reject(422, '只能选择这条灵感的附件')
    data.ideaSource = { id, version, authorId: idea.author_id }
  }
  await checkRelatedMaterials(tx, actor, '', data)
  data.card = { ...data.card, state: draft ? 'draft' : 'published' }
  const record = await insert(tx, actor, 'material', input, data, undefined, false)
  return (await materialViews(tx, actor, [record]))[0]
}

export async function find(tx: PoolClient, actor: Actor, kind: EntityKind, id: string, { lock = false, history = false } = {}) {
  const res = await tx.query(
    `SELECT * FROM desk_records WHERE team_id=$1 AND id=$2 AND kind=$3
    AND (kind<>'draft' OR author_id=$4) ${lock ? 'FOR UPDATE' : ''}`,
    [actor.teamId, id, kind, actor.id]
  )
  const row = res.rows[0]
  // Removed ideas and delisted materials stay readable to their author (and a delisted material to admins, who may
  // relist it); a hidden artifact only leaves the product list and stays readable everywhere it is linked.
  const archivedHidden = row?.archived_at && kind !== 'artifact' && row.author_id !== actor.id && !history &&
    !(kind === 'material' && actor.role === 'admin')
  if (!row || archivedHidden ||
      (kind === 'material' && !canReadMaterialVersion(actor, row, row))) reject(404, '记录不存在或不可见')
  if (lock && (row.author_id !== actor.id || row.data.preset)) reject(403, '只有本人可以编辑这条记录')
  return row
}

async function checkRelatedMaterials(tx: PoolClient, actor: Actor, materialId: string, data: Input) {
  if (data.relatedMaterials !== undefined) {
    if (!Array.isArray(data.relatedMaterials) || data.relatedMaterials.length > 20 ||
        data.relatedMaterials.some((id: unknown) => typeof id !== 'string' || !id || id.length > 200))
      reject(422, '关联素材无效')
    data.relatedMaterials = [...new Set(data.relatedMaterials)]
    for (const id of data.relatedMaterials) {
      if (id === materialId) reject(422, '不能关联当前素材')
      const related = await find(tx, actor, 'material', id)
      if (related.data.card?.state === 'draft') reject(404, '关联素材尚未发布')
    }
  }
}

export function checkVersion(value: unknown, row: Input) {
  if (!Number.isInteger(value) || Number(value) < 1) reject(400, '请传入保存前的版本')
  if (value !== row.version) reject(409, '其他操作已更新记录，请刷新后重试')
}

async function archiveIdea(tx: PoolClient, actor: Actor, id: string, input: Input) {
  const row = await find(tx, actor, 'idea', id, { lock: true })
  checkVersion(input.version,row)
  if (typeof input.archived !== 'boolean') reject(400,'请选择移除或恢复灵感')
  if (Boolean(row.archived_at) === input.archived) return toRecord(row)
  const saved = await tx.query(
    `UPDATE desk_records SET archived_at=CASE WHEN $3 THEN now() ELSE NULL END,
     modified_at=now(),version=version+1 WHERE team_id=$1 AND id=$2 RETURNING *`,
    [actor.teamId,id,input.archived])
  await logUndo(tx,actor,id,'idea',toRecord(row),saved.rows[0].version)
  return writeCoreVersion(tx,saved.rows[0])
}

// 成品不能删除：它连着发布登记、帖子读数和用过的素材版本。隐藏只让它离开成品库列表，统计、日历和链接照常；
// 作者或管理员可在「已隐藏」里恢复。不产生新版本。
async function hideArtifact(tx: PoolClient, actor: Actor, id: string, input: Input) {
  const row = await find(tx, actor, 'artifact', id)
  if (row.author_id !== actor.id && actor.role !== 'admin') reject(403, '只有作者或管理员可以隐藏成品')
  checkVersion(input.version, row)
  if (typeof input.hidden !== 'boolean') reject(400, '请选择隐藏或恢复成品')
  if (Boolean(row.archived_at) === input.hidden) return toRecord(row)
  const saved = await tx.query(
    'UPDATE desk_records SET archived_at=CASE WHEN $3 THEN now() ELSE NULL END WHERE team_id=$1 AND id=$2 RETURNING *',
    [actor.teamId, id, input.hidden])
  return toRecord(saved.rows[0])
}

async function copy(tx: PoolClient, actor: Actor, kind: 'idea' | 'material', src: Input, forDraft = false) {
  if (kind === 'idea') {
    // Writes hold the member row lock, so even two windows collecting at once reuse one copy.
    const existing = await tx.query(
      `SELECT d.*,v.snapshot AS original FROM desk_records d JOIN desk_versions v
       ON v.team_id=d.team_id AND v.id=d.id AND v.version=1
       WHERE d.team_id=$1 AND d.author_id=$2 AND d.kind='idea' AND d.data ? 'origin'
       AND d.data->'origin'->>'id'=$3 AND d.data->'origin'->>'version'=$4
       ORDER BY (d.archived_at IS NULL) DESC,d.created_at,d.id LIMIT 1`, [actor.teamId,actor.id,src.id,String(src.version)])
    if (existing.rows.length) {
      const saved = existing.rows[0]
      const record = saved.archived_at ? await archiveIdea(tx,actor,saved.id,{archived:false,version:saved.version}) : toRecord(saved)
      return forDraft ? saved.original : { ...record, alreadyCollected: true }
    }
  }
  const data = { ...src.data, origin: { id: src.id, version: src.version, authorId: src.author_id } }
  if (kind === 'idea') data.rootIdeaId = src.data.rootIdeaId || src.id
  else {
    if (src.data.card?.state === 'draft') reject(422, '请先发布这条素材')
    data.card = { ...src.data.card }
    delete data.card.aiRunId
    data.untested = true
  }
  const value = await insert(
    tx,
    actor,
    kind,
    { title: src.title, body: src.body, tags: src.tags, kind: src.subtype },
    data,
    randomUUID(),
    !data.capture
  )
  if (kind === 'idea') await addPosition(tx, actor, value.id)
  return kind === 'material' ? (await materialViews(tx, actor, [value]))[0] : value
}

async function ensureStyles(tx: PoolClient, teamId: string) {
  const existing = new Set(
    (
      await tx.query(
        "SELECT id FROM desk_records WHERE team_id=$1 AND kind='style' AND data->>'preset'='true'",
        [teamId]
      )
    ).rows.map((r) => r.id)
  )
  for (const style of STYLE_PRESETS) {
    if (existing.has(style.id)) continue
    const result = await tx.query(
      `INSERT INTO desk_records (team_id,id,kind,author_id,title,body,subtype,data)
      VALUES ($1,$2,'style','@presets',$3,$4,$5,$6::jsonb) ON CONFLICT DO NOTHING RETURNING *`,
      [
        teamId,
        style.id,
        style.name,
        style.summary,
        style.category,
        JSON.stringify({ ...style, preset: true })
      ]
    )
    if (result.rowCount) await writeCoreVersion(tx, result.rows[0])
  }
}

export async function draftData(tx: PoolClient, actor: Actor, input: Input, old: Input = {}, includeMaterialTitles = false) {
  const data = await checkedData(tx, actor, input, old)
  for (const field of ['materials', 'appliedMaterials']) {
    if (!Object.hasOwn(input, field)) continue
    if (!Array.isArray(input[field])) reject(400, '素材须为有序列表')
    const normalized = []
    for (const value of input[field]) {
      const link = object(value, '素材引用')
      const usage = stringField(link.usage, '素材用途', 'reference')
      if (field === 'appliedMaterials' && !['insert', 'attach'].includes(usage)) reject(400, '直接使用的素材用途无效')
      const row = await find(tx, actor, 'material', stringField(link.id, '素材编号'))
      const version = link.version ?? row.version
      if (!Number.isInteger(version) || version < 1) reject(400, '素材版本无效')
      const versionRow = await tx.query(
        "SELECT snapshot FROM desk_versions WHERE team_id=$1 AND id=$2 AND version=$3",
        [actor.teamId, row.id, version]
      )
      const snapshot = versionRow.rows[0]?.snapshot
      if (!snapshot || snapshot.data?.card?.state === 'draft' || !canReadMaterialVersion(actor, row, snapshot))
        reject(400, '素材版本不存在')
      normalized.push({
        id: row.id,
        version,
        usage,
        ...((field === 'appliedMaterials' || includeMaterialTitles) && { title: versionRow.rows[0].snapshot.title }),
        authorId: row.author_id
      })
    }
    data[field] = normalized
  }
  if ('styleId' in input && (input.styleId !== old.styleId || !old.styleVersion)) {
    if (input.styleId) {
      await ensureStyles(tx, actor.teamId)
      const style = await find(tx, actor, 'style', stringField(input.styleId, '风格编号'))
      data.styleVersion = style.version
      data.styleSnapshot = toRecord(style)
    } else {
      delete data.styleVersion
      delete data.styleSnapshot
    }
  }
  return data
}

export async function recordMaterialUses(tx: PoolClient, actor: Actor, sourceId: string, materialIds: string[]) {
  if (!materialIds.length) return
  await tx.query(
      `INSERT INTO desk_activity(team_id,metric,source_id,draft_id,owner_id,actor_id,happened_at)
       SELECT $1,'materialUses',id,$2,author_id,$3,now() FROM desk_material_origins($1,$4::text[]) ON CONFLICT DO NOTHING`,
      [actor.teamId, sourceId, actor.id, materialIds]
    )
}

async function recordDraftActivity(tx: PoolClient, actor: Actor, draft: Input, manual: boolean) {
  const args = [actor.teamId, draft.id, actor.id]
  if (draft.data.rootIdeaId) {
    await tx.query(
      `INSERT INTO desk_activity(team_id,metric,source_id,draft_id,owner_id,actor_id,happened_at)
       SELECT team_id,'ideaUses',id,$2,author_id,$3,now() FROM desk_records
       WHERE team_id=$1 AND id=$4 AND kind='idea' ON CONFLICT DO NOTHING`,
      [...args, draft.data.rootIdeaId]
    )
  }
  const materials = [...(draft.data.materials || []), ...(Array.isArray(draft.data.appliedMaterials) ? draft.data.appliedMaterials : [])]
  await recordMaterialUses(tx, actor, draft.id, materials.map((m: Input) => m.id))
  if (manual) {
    await tx.query(
      `INSERT INTO desk_activity(team_id,metric,source_id,owner_id,actor_id,day_key,happened_at)
       SELECT id,'draftsSaved',$2,$3,$3,(now() AT TIME ZONE timezone)::date::text,now()
       FROM teams WHERE id=$1 ON CONFLICT DO NOTHING`, args
    )
  }
}

export async function newDraft(tx: PoolClient, actor: Actor, input: Input) {
  const prefs =
    (
      await tx.query('SELECT data FROM desk_preferences WHERE team_id=$1 AND user_id=$2', [
        actor.teamId,
        actor.id
      ])
    ).rows[0]?.data || {}
  const options = object(input.data, 'data')
  const defaultFormat = ['article', 'script'].includes(prefs.format) ? prefs.format : undefined
  const data = await draftData(tx, actor, {
    ...(prefs.styleId ? { styleId: prefs.styleId } : {}),
    ...(defaultFormat && { format: input.kind || defaultFormat }),
    ...options
  })
  let source
  if (input.ideaId) {
    let idea = toRecord(await find(tx, actor, 'idea', stringField(input.ideaId, '灵感编号')))
    if (idea.authorId !== actor.id)
      idea = await copy(tx, actor, 'idea', await find(tx, actor, 'idea', idea.id), true)
    data.idea = { id: idea.id, version: idea.version, authorId: idea.authorId }
    data.rootIdeaId = idea.data.rootIdeaId || idea.id
    if (input.useIdeaAttachments === true && !Object.hasOwn(options, 'attachments') && idea.data.attachments?.length) {
      const files = await checkedData(tx, actor, {attachments:idea.data.attachments})
      data.attachments = files.attachments
    }
    source = idea
  }
  return insert(
    tx,
    actor,
    'draft',
    { title: source?.title, body: source?.body, tags: source?.tags, kind: data.format, ...input },
    data
  )
}

async function archive(tx: PoolClient, actor: Actor, id: string, input: Input) {
  const draft = await find(tx, actor, 'draft', id, { lock: true })
  if (draft.data.making?.artifactId) reject(409, '请从一键创作回传本次成品')
  checkVersion(input.version, draft)
  const data = {
    ...draft.data,
    draft: { id: draft.id, version: draft.version, authorId: draft.author_id }
  }
  const kind = input.kind ?? (
    await tx.query('SELECT desk_artifact_kind($1,$2::jsonb) AS kind', [actor.teamId, JSON.stringify(data)])
  ).rows[0].kind
  if (!['article', 'video', 'mixed'].includes(kind)) reject(400, '无效成品类型')
  return insert(
    tx,
    actor,
    'artifact',
    { title: draft.title, body: draft.body, kind, tags: draft.tags },
    data
  )
}

async function logUndo(
  tx: PoolClient,
  actor: Actor,
  id: string,
  action: string,
  prior: Input,
  version: number
) {
  await tx.query(
    'INSERT INTO desk_undo(team_id,user_id,target,operation,prior,after_version) VALUES($1,$2,$3,$4,$5::jsonb,$6)',
    [actor.teamId, actor.id, id, action, JSON.stringify(prior), version]
  )
}

async function edit(
  tx: PoolClient,
  actor: Actor,
  kind: EntityKind,
  id: string,
  input: Input,
  selected = false,
  revisedProduction?: Input
) {
  const row = await find(tx, actor, kind, id, { lock: true })
  checkVersion(input.version, row)
  let body = stringField(input.body, '正文', row.body)
  if (selected) {
    const { start, end, selectedText, replacement } = input
    if (
      !Number.isInteger(start) ||
      !Number.isInteger(end) ||
      start < 0 ||
      end <= start ||
      end > row.body.length ||
      typeof selectedText !== 'string' ||
      typeof replacement !== 'string'
    )
      reject(400, '选段无效')
    if (row.body.slice(start, end) !== selectedText) reject(409, '正文已更新，请重新选择段落')
    body = row.body.slice(0, start) + replacement + row.body.slice(end)
  }
  const patch = {...object(input.data, 'data')}
  if (kind==='draft' && row.data.making?.artifactId && ('materials' in patch || 'appliedMaterials' in patch))
    reject(409,'请从一键创作保存本次选材')
  if (input.appendAttachments === true && Array.isArray(patch.attachments)) {
    const files = new Map()
    for (const entry of [...(row.data.attachments || []), ...patch.attachments]) {
      const key = typeof entry === 'string' ? entry : entry?.id
      if (!files.has(key)) files.set(key,entry)
    }
    patch.attachments = [...files.values()]
  }
  const previousData = kind === 'material' && input.kind !== undefined && input.kind !== row.subtype && row.data.card
    ? { ...row.data, card: { ...row.data.card, fields: {} } } : row.data
  const data =
    kind === 'draft'
      ? await draftData(tx, actor, patch, row.data)
      : await checkedData(tx, actor, patch, previousData)
  if (revisedProduction) data.production = revisedProduction
  if (kind === 'material') {
    await attachMaterialProgramFields(tx, actor, row, data, input.assistIds)
    await checkMaterialCard(tx, actor, {
      id, kind: input.kind ?? row.subtype, title: input.title ?? row.title, body
    }, data, { previous: row, gate: !await materialMayEditIncomplete(tx, actor, row) })
    data.materialTemplate = true
  }
  if (kind === 'material' && 'relatedMaterials' in patch &&
      JSON.stringify(patch.relatedMaterials) !== JSON.stringify(row.data.relatedMaterials))
    await checkRelatedMaterials(tx, actor, id, data)
  if (kind === 'idea' && Object.hasOwn(input, 'webUrl')) {
    if (row.data.source && row.data.source.type !== 'web') reject(400,'采集来源保留原始出处，可在正文中补充其他链接')
    if (typeof input.webUrl !== 'string') reject(400,'请输入网页链接')
    if (!input.webUrl) delete data.source
    else {
      let url: URL
      try { url = new URL(input.webUrl) } catch { reject(400,'请输入有效的网页链接') }
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) reject(400,'请输入普通网页链接')
      data.source = {type:'web',url:url.href}
    }
  }
  if (['idea', 'material', 'artifact'].includes(kind)) {
    const reviewed = new Set<string>(row.data.reviewedFields || [])
    if ('tags' in input && JSON.stringify(labels(input.tags)) !== JSON.stringify(row.tags))
      reviewed.add('tags')
    for (const field of ['summary', 'outline'])
      if (field in patch && patch[field] !== row.data[field]) reviewed.add(field)
    if (reviewed.size) data.reviewedFields = [...reviewed]
  }
  const result = await tx.query(
    `UPDATE desk_records SET title=$1,body=$2,tags=$3,subtype=$4,data=$5::jsonb,
    modified_at=now(),version=version+1 WHERE team_id=$6 AND id=$7 AND version=$8 RETURNING *`,
    [
      stringField(input.title, '标题', row.title),
      body,
      labels(input.tags, row.tags),
      stringField(input.kind, '类型', row.subtype),
      JSON.stringify(data),
      actor.teamId,
      id,
      row.version
    ]
  )
  if (!result.rowCount) reject(409, '版本已变化')
  await logUndo(tx, actor, id, kind, toRecord(row), row.version + 1)
  const saved = await writeCoreVersion(tx, result.rows[0])
  if (kind === 'draft' && !saved.data.making)
    await recordDraftActivity(tx, actor, saved, input.manualSave === true && !selected)
  return saved
}

// Conditions are bound as parameters. Only known columns and directions enter the SQL.
export async function list(tx: PoolClient, actor: Actor, kind: EntityKind, query: Input) {
  if (kind === 'style') await ensureStyles(tx, actor.teamId)
  const args: unknown[] = [actor.teamId, kind]
  const teamIdeas = kind === 'idea' && query.scope === 'team'
  const where = ['team_id=$1', 'kind=$2']
  const bind = (value: unknown) => {
    args.push(value)
    return '$' + args.length
  }
  if (kind === 'draft') where.push('author_id=' + bind(actor.id))
  if (kind === 'material')
    where.push("(coalesce(data#>>'{card,state}','published')<>'draft' OR author_id=" + bind(actor.id) + ')')
  if (kind === 'material' && query.ideaId)
    where.push("data#>>'{ideaSource,id}'=" + bind(query.ideaId))
  if (kind === 'idea') {
    if (query.scope === 'archived') where.push('archived_at IS NOT NULL','author_id=' + bind(actor.id))
    else where.push('archived_at IS NULL')
  }
  if (teamIdeas) where.push('(visible_since IS NOT NULL OR verified IS NOT TRUE)')
  if (query.authorId) where.push('author_id=' + bind(query.authorId))
  if (query.tag) where.push(bind(query.tag) + '=ANY(tags)')
  if (query.kind) where.push('subtype=' + bind(query.kind))
  const rankedMaterials = kind === 'material' && query.library === '1'
  // Delisted materials and hidden artifacts leave every list; scope=archived (materials) or scope=hidden (artifacts)
  // lists them for their author, or for everyone's when the reader is an admin.
  const setAside = (kind === 'material' && query.scope === 'archived') || (kind === 'artifact' && query.scope === 'hidden')
  if (kind === 'material' || kind === 'artifact') {
    if (!setAside) where.push('archived_at IS NULL')
    else {
      where.push('archived_at IS NOT NULL')
      if (actor.role !== 'admin') where.push('author_id=' + bind(actor.id))
    }
  }
  if (rankedMaterials) {
    if (query.category) {
      const kinds = query.category === 'file' ? ['file', ...legacyFileKinds] : [query.category]
      where.push('subtype=ANY(' + bind(kinds) + '::text[])')
    }
  }
  if (kind === 'artifact' && (query.publication || query.platform)) {
    const states: Record<string, string[]> = {
      sent: ['sent'],
      pending: ['scheduled', 'preparing', 'sending'],
      failed: ['failed'],
      unknown: ['unknown'],
      not_sent: ['sent']
    }
    if (query.publication && !Object.hasOwn(states, query.publication)) reject(400, '发布状态无效')
    if (query.platform && !['x', 'telegram'].includes(query.platform)) reject(400, '平台无效')
    const conditions = ['d.team_id=desk_records.team_id', 'd.artifact_id=desk_records.id']
    if (query.publication)
      conditions.push('d.status=ANY(' + bind(states[query.publication]) + '::text[])')
    if (query.platform) conditions.push('c.platform=' + bind(query.platform))
    const exists =
      'EXISTS(SELECT 1 FROM desk_deliveries d JOIN desk_connections c ON c.id=d.connection_id WHERE ' +
      conditions.join(' AND ') +
      ')'
    where.push(query.publication === 'not_sent' ? 'NOT ' + exists : exists)
  }
  if (query.q) {
    const term = bind(query.q)
    where.push(
      `strpos(lower(concat_ws(' ',title,body,array_to_string(tags,' '),data->>'url',data->'source'->>'url',data->>'platform'${
        teamIdeas ? ",data->>'outline',data->>'summary'" : rankedMaterials ? ",data->>'summary',data->>'trial',data->>'materialUrl'" : ''
      })),lower(${term}))>0`
    )
  }
  if (query.clock && !['published', 'modified'].includes(query.clock)) reject(400, '日期口径无效')
  if (query.order && !['asc', 'desc'].includes(query.order)) reject(400, '排序无效')
  const stamp =
    teamIdeas ? query.clock === 'modified' ? 'coalesce(feed_modified_at,feed_published_at)' : 'feed_published_at'
    : kind === 'idea'
      ? query.clock === 'modified'
        ? 'coalesce(modified_at,first_published_at)'
        : 'first_published_at'
      : 'created_at'
  if (query.from || query.to) {
    const team = await tx.query('SELECT timezone FROM teams WHERE id=$1', [actor.teamId])
    const tz = team.rows[0].timezone
    try {
      new Intl.DateTimeFormat('en', { timeZone: tz })
    } catch {
      reject(400, '无效时区')
    }
    if (query.from && query.to && query.from > query.to) reject(400, '起始日期晚于结束日期')
    const zone = bind(tz)
    for (const key of ['from', 'to']) {
      if (!query[key]) continue
      const date = String(query[key]),
        normalized = new Date(date + 'T00:00:00Z')
      if (
        !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
        !Number.isFinite(normalized.getTime()) ||
        normalized.toISOString().slice(0, 10) !== date
      )
        reject(400, '无效日期')
      const day = bind(date)
      where.push(
        key === 'from'
          ? `${stamp}>=(${day}::date::timestamp AT TIME ZONE ${zone})`
          : `${stamp}<((${day}::date + 1)::timestamp AT TIME ZONE ${zone})`
      )
    }
  }
  const direction = query.order === 'asc' ? 'ASC' : 'DESC'
  const source = teamIdeas ? `(
    SELECT d.*, f.verified, f.visible_since,
      CASE WHEN f.verified THEN f.visible_since ELSE d.first_published_at END AS feed_published_at,
      CASE WHEN f.verified THEN f.content_changed_at ELSE d.modified_at END AS feed_modified_at
    FROM desk_records d LEFT JOIN desk_idea_copy_feed f USING(team_id,id,version)
  ) AS desk_records` : rankedMaterials ? `(
    SELECT r.*,coalesce(a.uses,0)::int AS material_uses
    FROM desk_records r LEFT JOIN (
      SELECT source_id,count(*) AS uses FROM desk_activity
      WHERE team_id=$1 AND metric='materialUses' GROUP BY source_id
    ) a ON a.source_id=r.id WHERE r.team_id=$1
  ) AS desk_records` : 'desk_records'
  const rank = rankedMaterials && query.sort !== 'time' ? 'material_uses DESC,' : ''
  const result = await tx.query(
    `SELECT * FROM ${source} WHERE ${where.join(' AND ')} ORDER BY ${rank}${stamp} ${direction},id ${direction}`,
    args
  )
  const records = result.rows.map(row => teamIdeas ? {
    ...toRecord(row), boardPublishedAt: row.feed_published_at, boardModifiedAt: row.feed_modified_at,
    attributedTo: row.verified ? row.data.origin.authorId : null
  } : rankedMaterials ? { ...toRecord(row), materialUses: row.material_uses } : toRecord(row))
  return { items: kind === 'material' ? await materialViews(tx, actor, records) : records }
}

async function board(tx: PoolClient, actor: Actor, owner: string) {
  const result = await tx.query(
    `SELECT d.*,p.x,p.y,p.r,p.version AS pv FROM desk_records d
    JOIN desk_positions p ON p.team_id=d.team_id AND p.idea_id=d.id AND p.owner_id=d.author_id
    WHERE d.team_id=$1 AND d.author_id=$2 AND d.kind='idea' AND d.archived_at IS NULL ORDER BY d.created_at,d.id`,
    [actor.teamId, owner]
  )
  return {
    items: result.rows.map((row) => ({
      ...toRecord(row),
      pos: { x: row.x, y: row.y, r: row.r, version: row.pv }
    }))
  }
}

async function move(tx: PoolClient, actor: Actor, id: string, input: Input) {
  await find(tx, actor, 'idea', id, { lock: true })
  const loc = await tx.query(
    'SELECT * FROM desk_positions WHERE team_id=$1 AND owner_id=$2 AND idea_id=$3 FOR UPDATE',
    [actor.teamId, actor.id, id]
  )
  const old = loc.rows[0]
  if (!old) reject(404, '卡位不存在')
  checkVersion(input.version, old)
  const r = input.r ?? old.r
  if (![input.x, input.y, r].every(Number.isFinite)) reject(400, '坐标必须是有限数值')
  const res = await tx.query(
    `UPDATE desk_positions SET x=$1,y=$2,r=$3,version=version+1
    WHERE team_id=$4 AND owner_id=$5 AND idea_id=$6 RETURNING x,y,r,version`,
    [input.x, input.y, r, actor.teamId, actor.id, id]
  )
  await logUndo(
    tx,
    actor,
    id,
    'position',
    { x: old.x, y: old.y, r: old.r, version: old.version },
    res.rows[0].version
  )
  return res.rows[0]
}

async function undo(tx: PoolClient, actor: Actor) {
  const res = await tx.query(
    `SELECT * FROM desk_undo WHERE team_id=$1 AND user_id=$2 AND NOT consumed
    ORDER BY seq DESC LIMIT 1 FOR UPDATE`,
    [actor.teamId, actor.id]
  )
  const step = res.rows[0]
  if (!step) reject(404, '没有可撤销的操作')
  const p = step.prior
  let result
  if (step.operation === 'position') {
    const changed = await tx.query(
      `UPDATE desk_positions SET x=$1,y=$2,r=$3,version=version+1
      WHERE team_id=$4 AND owner_id=$5 AND idea_id=$6 AND version=$7 RETURNING x,y,r,version`,
      [p.x, p.y, p.r, actor.teamId, actor.id, step.target, step.after_version]
    )
    if (!changed.rowCount) reject(409, '位置已经变化，无法直接撤销')
    result = changed.rows[0]
  } else {
    const record = await find(tx, actor, step.operation, step.target, { lock: true })
    checkVersion(step.after_version, record)
    const changed = await tx.query(
      `UPDATE desk_records SET title=$1,body=$2,tags=$3,subtype=$4,data=$5::jsonb,
      archived_at=$8,modified_at=now(),version=version+1 WHERE team_id=$6 AND id=$7 RETURNING *`,
      [p.title, p.body, p.tags, p.kind, JSON.stringify(p.data), actor.teamId, step.target, p.archivedAt ?? null]
    )
    result = await writeCoreVersion(tx, changed.rows[0])
  }
  await tx.query('UPDATE desk_undo SET consumed=true WHERE seq=$1', [step.seq])
  // The preceding edit is eligible for another undo only if it produced the revision restored here.
  await tx.query(
    `UPDATE desk_undo SET after_version=$1
    WHERE team_id=$2 AND user_id=$3 AND target=$4 AND operation=$5 AND NOT consumed AND after_version=$6`,
    [result.version, actor.teamId, actor.id, step.target, step.operation, p.version]
  )
  return result
}

function fingerprint(req: any) {
  // JSON serialization order of fields can change when clients retry the same operation.
  const sorted = (v: any): any =>
    Array.isArray(v)
      ? v.map(sorted)
      : v && typeof v === 'object'
        ? Object.fromEntries(
            Object.keys(v)
              .sort()
              .map((k) => [k, sorted(v[k])])
          )
        : v
  return createHash('sha256')
    .update(req.method + ' ' + req.url + ' ' + JSON.stringify(sorted(req.body ?? {})))
    .digest('hex')
}

export async function transaction(
  pool: Pool,
  req: any,
  writing: boolean,
  action: (tx: PoolClient, actor: Actor) => Promise<any>
) {
  const actor: Actor = req.actor
  if (!actor?.id || actor.teamId !== req.params.teamId) reject(403, '团队不可用')
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const role = await lockedMemberRole(client, actor, writing)
    if (!role) reject(403, '工作台访问权已撤回')
    const key = writing ? req.headers['idempotency-key'] : undefined
    let response
    let replay = false
    if (key !== undefined) {
      if (typeof key !== 'string' || key.length === 0 || key.length > 200) reject(400, '重试标识无效')
      const hash = fingerprint(req)
      const saved = await client.query(
        `INSERT INTO desk_requests(team_id,user_id,key,fingerprint)
        VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING`,
        [actor.teamId, actor.id, key, hash]
      )
      if (!saved.rowCount) {
        const existing = (
          await client.query(
            'SELECT fingerprint,response FROM desk_requests WHERE team_id=$1 AND user_id=$2 AND key=$3',
            [actor.teamId, actor.id, key]
          )
        ).rows[0]
        if (existing.fingerprint !== hash) reject(409, '该重试标识已用于另一项操作')
        response = existing.response
        replay = true
      }
    }
    if (!replay) {
      response = await action(client, { ...actor, role })
      if (key)
        await client.query(
          'UPDATE desk_requests SET response=$4::jsonb WHERE team_id=$1 AND user_id=$2 AND key=$3',
          [actor.teamId, actor.id, key, JSON.stringify(response)]
        )
    }
    await client.query('COMMIT')
    return response
  } catch (err) {
    await client.query('ROLLBACK')
    throw err
  } finally {
    client.release()
  }
}

export async function storedWrite(pool: Pool, req: any) {
  return transaction(pool, req, false, async (tx, actor) => {
    const { rows: [entry] } = await tx.query(
      'SELECT fingerprint,response FROM desk_requests WHERE team_id=$1 AND user_id=$2 AND key=$3',
      [actor.teamId, actor.id, req.headers['idempotency-key']]
    )
    if (!entry) return null
    if (entry.fingerprint !== fingerprint(req)) reject(409, '该重试标识已用于另一项操作')
    return entry.response
  })
}

export async function registerCore(app: FastifyInstance, pool: Pool) {
  type Handler = (tx: PoolClient, actor: Actor, body: Input, req: any) => Promise<any>
  function route(method: 'GET' | 'POST' | 'PUT' | 'PATCH', path: string, fn: Handler) {
    app.route({
      method,
      url: prefix + path,
      handler: (req: any) =>
        transaction(pool, req, method !== 'GET', async (tx, actor) => {
          const value = await fn(tx, actor, object(req.body, '请求正文'), req)
          if (value?.entityType === 'idea') return (await ideaAttachments(tx, actor.teamId, [value]))[0]
          if (value?.items?.[0]?.entityType === 'idea')
            return { ...value, items: await ideaAttachments(tx, actor.teamId, value.items) }
          return value
        })
    })
  }
  for (const [plural, kind] of Object.entries(resources)) {
    const path = '/' + plural
    route('GET', path, (tx, actor, _body, req) => list(tx, actor, kind, req.query))
    route('GET', path + '/:id', async (tx, actor, _body, req) => {
      const record = toRecord(await find(tx, actor, kind, req.params.id))
      if (kind==='artifact') {
        const [likes,publishedLinks]=await Promise.all([artifactLikes(tx,actor.teamId,record.id),
          activePublishedLinks(tx,actor.teamId,record.id)])
        const data=publishedLinks.length || record.data.handoff?.publishedLinks
          ? {...record.data,handoff:{...record.data.handoff,publishedLinks}} : record.data
        return {...record,...likes,data}
      }
      return kind === 'material' ? (await materialViews(tx, actor, [record]))[0] : record
    })
    route('POST', path, async (tx, actor, body, req) => {
      if (kind === 'idea') return createIdea(tx, actor, body, {activityOrigin:ideaActivityOrigin(req.headers)})
      if (kind === 'draft') return newDraft(tx, actor, body)
      if (kind === 'material') return createMaterialRecord(tx, actor, body)
      const data = await checkedData(tx, actor, body.data)
      if (body.source) data.source = hotSource(body.source)
      return insert(tx, actor, kind, body, data)
    })
    route('PATCH', path + '/:id', async (tx, actor, body, req) => {
      if (kind === 'material' && ['state','aiRunId'].some(key => Object.hasOwn(body, key)))
        reject(400, '素材状态和来源由服务端记录')
      if (
        kind === 'artifact' &&
        (Object.keys(body).some((k) => !['version', 'tags', 'data'].includes(k)) ||
          Object.keys(object(body.data, 'data')).some((k) => k !== 'summary'))
      )
        reject(400, '成品版本已确认，仅可更正标签和摘要')
      const record = await edit(tx, actor, kind, req.params.id, body)
      return kind === 'material' ? (await materialViews(tx, actor, [record]))[0] : record
    })
    if (kind === 'idea' || kind === 'material') {
      route('POST', path + '/:id/copy', async (tx, actor, _body, req) =>
        copy(tx, actor, kind, await find(tx, actor, kind, req.params.id))
      )
    }
    route('GET', path + '/:id/versions/:version', async (tx, actor, _body, req) => {
      const record = await find(tx, actor, kind, req.params.id, { history: true })
      const version = Number(req.params.version)
      if (!Number.isSafeInteger(version) || version < 1) reject(400, '无效版本')
      const result = await tx.query(
        'SELECT snapshot FROM desk_versions WHERE team_id=$1 AND id=$2 AND version=$3',
        [actor.teamId, record.id, version]
      )
      const snapshot = result.rows[0]?.snapshot
      if (!snapshot || (kind === 'material' && !canReadMaterialVersion(actor, record, snapshot)))
        reject(404, '版本不存在')
      return kind === 'material' ? (await materialViews(tx, actor, [snapshot]))[0] : snapshot
    })
  }
  route('GET', '/materials/:id/versions', async (tx, actor, _body, req) => {
    const material = await find(tx, actor, 'material', req.params.id)
    const { rows } = await tx.query(
      'SELECT v.version FROM desk_versions v JOIN desk_records r USING(team_id,id) ' +
      'WHERE v.team_id=$1 AND v.id=$2 AND ' + visibleMaterialVersionSql('v', 'r', '$3') + ' ORDER BY v.version DESC',
      [actor.teamId, material.id, actor.id]
    )
    return { items: rows.map(row => row.version) }
  })
  route('GET', '/materials/:id/feedback', async (tx, actor, _body, req) => {
    const material = await find(tx, actor, 'material', req.params.id)
    const { rows } = await tx.query(
      `SELECT id,version,author_id AS "authorId",body,restricted,created_at AS "createdAt"
       FROM desk_material_feedback WHERE team_id=$1 AND material_id=$2 ORDER BY created_at,id`,
      [actor.teamId, material.id]
    )
    return { items: rows.filter(row => canSeeRestricted(actor, { ...row, teamId: actor.teamId, targetAuthorIds: [material.author_id] })) }
  })
  route('POST', '/materials/:id/feedback', async (tx, actor, body, req) => {
    const material = await find(tx, actor, 'material', req.params.id)
    const text = stringField(body.body, '心得')
    if (!text.trim() || text.length > 6000) reject(422, '请输入 6000 字以内的心得')
    if (!Number.isSafeInteger(body.version) || body.version < 1) reject(422, '请选择实际使用的版本')
    if (body.restricted!==undefined && typeof body.restricted!=='boolean') reject(422,'心得可见范围无效')
    const saved = await tx.query(
      `INSERT INTO desk_material_feedback(team_id,material_id,id,version,author_id,body,restricted)
       SELECT team_id,id,$3,version,$4,$5,$7 FROM desk_versions WHERE team_id=$1 AND id=$2 AND version=$6
       AND coalesce(snapshot#>>'{data,card,state}','published')='published'
       RETURNING id,version,author_id AS "authorId",body,restricted,created_at AS "createdAt"`,
      [actor.teamId, material.id, randomUUID(), actor.id, text, body.version, body.restricted === true]
    )
    if (!saved.rowCount) reject(404, '素材版本不可用')
    return saved.rows[0]
  })
  route('GET', '/ideas/:id/lineage', async (tx, actor, _body, req) => {
    const idea = await find(tx, actor, 'idea', req.params.id)
    const version = Number(req.query.version ?? idea.version)
    if (!Number.isSafeInteger(version) || version < 1 || version > idea.version) reject(400,'无效版本')
    const { rows } = await tx.query(
      `WITH RECURSIVE trail AS (
         SELECT v.id,v.version,v.snapshot,ARRAY[v.id] AS path FROM desk_versions v
         WHERE v.team_id=$1 AND v.id=$2 AND v.version=$3
         UNION ALL
         SELECT p.id,p.version,p.snapshot,t.path||p.id FROM trail t JOIN desk_versions p
         ON p.team_id=$1 AND p.id=t.snapshot->'data'->'origin'->>'id'
         AND p.version::text=t.snapshot->'data'->'origin'->>'version'
         AND p.snapshot->>'authorId'=t.snapshot->'data'->'origin'->>'authorId'
         WHERE p.snapshot->>'entityType'='idea' AND NOT p.id=ANY(t.path)
       ) SELECT id,version,snapshot->>'authorId' AS "authorId",snapshot->>'title' AS title,
         (snapshot->'data'->'origin' IS NULL) AS original FROM trail
       WHERE cardinality(path)>1 ORDER BY cardinality(path)`, [actor.teamId,idea.id,version])
    return { items: rows }
  })
  route('GET', '/boards/:ownerId', (tx, actor, _body, req) => board(tx, actor, req.params.ownerId))
  route('POST', '/ideas/:id/archive', (tx,actor,body,req) => archiveIdea(tx,actor,req.params.id,body))
  route('PUT', '/ideas/:id/position', (tx, actor, body, req) => move(tx, actor, req.params.id, body))
  route('POST', '/drafts/:id/selection', (tx, actor, body, req) =>
    edit(tx, actor, 'draft', req.params.id, body, true)
  )
  route('POST', '/drafts/:id/visual-plan', async (tx, actor, _body, req) => {
    const draft = await find(tx, actor, 'draft', req.params.id)
    if (draft.data.making?.artifactId) {
      const {rows:[flow]}=await tx.query('SELECT entry FROM desk_makings WHERE team_id=$1 AND id=$2 AND author_id=$3',
        [actor.teamId,draft.data.making.artifactId,actor.id])
      if (flow?.entry==='blank') reject(409,'空白开始不调用 AI')
    }
    reject(410,'请在一键创作的方案步骤修改配图')
  })
  route('POST', '/drafts/:id/archive', (tx, actor, body, req) => archive(tx, actor, req.params.id, body))
  route('POST', '/artifacts/:id/hide', (tx, actor, body, req) => hideArtifact(tx, actor, req.params.id, body))
  route('POST', '/undo', (tx, actor) => undo(tx, actor))
  route('POST', '/migration/cards', async (tx, actor, body, req) => {
    const batch = stringField(body.sourceId, '备份标识'),
      oldId = stringField(body.legacyId, '旧卡编号')
    if (!batch || !oldId || !req.headers['idempotency-key']) reject(400, '缺少迁移来源或重试标识')
    const original = object(body.idea, '认领的灵感')
    const source = { type: 'migration', id: oldId, backup: batch }
    const idea = await createIdea(tx, actor, { ...original, source })
    if (!Array.isArray(body.drafts)) reject(400, '旧稿须为列表')
    const drafts = []
    for (const item of body.drafts) {
      const post = object(item, '旧稿')
      drafts.push((await newDraft(tx, actor, { ...post, ideaId: idea.id })).id)
    }
    return { legacyId: oldId, ideaId: idea.id, draftIds: drafts }
  })
  const importFile = async (req: any) => {
    const digest = req.params.digest,
      name = req.query.name
    if (
      !(req.body instanceof Readable) ||
      !/^[a-f0-9]{64}$/.test(digest) ||
      typeof name !== 'string' ||
      !name ||
      /[\\/\x00-\x1F]/.test(name)
    )
      reject(400, '文件名或文件摘要无效')
    // Identity of a file upload is its verified digest, scoped to the claiming member and original name.
    const scoped = { params: req.params, actor: req.actor, headers: {} }
    const keys = [req.actor.teamId, req.actor.id, digest, name]
    // Commit the object identifier before streaming. A crash or failed delete
    // leaves a durable key that the next import of the same file can recover.
    const reservation = await transaction(pool, scoped, true, async tx => {
      const saved = await tx.query(
        'SELECT descriptor FROM desk_migration_files WHERE team_id=$1 AND user_id=$2 AND digest=$3 AND name=$4', keys)
      if (saved.rows.length) return { descriptor: saved.rows[0].descriptor }
      const candidate = randomUUID()
      const stage = await tx.query(
        `INSERT INTO desk_import_staging(team_id,user_id,digest,name,file_id) VALUES($1,$2,$3,$4,$5)
         ON CONFLICT(team_id,user_id,digest,name) DO UPDATE SET name=excluded.name RETURNING file_id`, [...keys, candidate])
      return { id: stage.rows[0].file_id }
    })
    if (reservation.descriptor) {
      req.body.resume()
      return reservation.descriptor
    }
    const stageId = reservation.id
    try {
      return await transaction(pool, scoped, true, async (tx, actor) => {
        const saved = await tx.query(
          'SELECT descriptor FROM desk_migration_files WHERE team_id=$1 AND user_id=$2 AND digest=$3 AND name=$4', keys)
        if (saved.rows.length) {
          req.body.resume()
          return saved.rows[0].descriptor
        }
        await discardStagedFile(tx, actor.teamId, stageId)
        const hash = createHash('sha256')
        const checked = new Transform({
          transform(chunk, _enc, next) {
            hash.update(chunk)
            next(null, chunk)
          },
          flush(next) {
            next(
              hash.digest('hex') === digest
                ? null
                : Object.assign(new Error('文件摘要不匹配'), { statusCode: 400 })
            )
          }
        })
        const storing = saveFile(tx, actor.teamId, actor.id, name, checked, stageId).catch((err: Error) => {
          checked.destroy(err)
          throw err
        })
        const [transfer, storage] = await Promise.allSettled([pipeline(req.body, checked), storing])
        if (storage.status === 'rejected') throw storage.reason
        if (transfer.status === 'rejected') throw transfer.reason
        const file = storage.value
        await tx.query(
          'INSERT INTO desk_migration_files(team_id,user_id,digest,name,descriptor) VALUES($1,$2,$3,$4,$5::jsonb)',
          [...keys, JSON.stringify(file)]
        )
        await tx.query('DELETE FROM desk_import_staging WHERE file_id=$1', [stageId])
        return file
      })
    } catch (error) {
      // An ambiguous COMMIT may already have published the object.
      await transaction(pool, scoped, true, async (tx, actor) => {
        const pending = await tx.query('SELECT 1 FROM desk_import_staging WHERE file_id=$1 FOR UPDATE', [stageId])
        if (pending.rowCount) await discardStagedFile(tx, actor.teamId, stageId)
      })
      throw error
    }
  }
  app.post(prefix + '/migration/files/:digest', importFile)
  app.post(prefix + '/files/import/:digest', importFile)
  route('GET', '/preferences', async (tx, actor) => {
    const prefs = await tx.query('SELECT data FROM desk_preferences WHERE team_id=$1 AND user_id=$2', [
      actor.teamId,
      actor.id
    ])
    return { data: prefs.rows[0]?.data ?? {} }
  })
  route('PUT', '/preferences', async (tx, actor, body) => {
    const data = object(body.data, 'data')
    if ('rules' in data) reject(400, '请通过写作建议入口启停个人规则')
    if (data.styleId) {
      await ensureStyles(tx, actor.teamId)
      await find(tx, actor, 'style', stringField(data.styleId, '风格编号'))
    }
    const result = await tx.query(
      `INSERT INTO desk_preferences(team_id,user_id,data) VALUES($1,$2,$3::jsonb)
      ON CONFLICT(team_id,user_id) DO UPDATE SET data=desk_preferences.data || EXCLUDED.data RETURNING data`,
      [actor.teamId, actor.id, JSON.stringify(data)]
    )
    return result.rows[0]
  })
}
