import { tavilyConfigured } from './team-settings.ts'
import { randomUUID } from 'node:crypto'
import { transaction } from './core.ts'
import { canonicalHotUrl } from './hot-capture.ts'
import { directionQuota, registerDirectionSearch } from './direction-search.ts'
import { httpError } from './jobs-feed.ts'
import { searchHotspots } from './hotspot-search.ts'
import { hasPersonalTextModel } from './personal-model.ts'

const prefix = '/v1/teams/:teamId/hotspots/directions'
const maxTopics = 12

export function topicText(value: unknown) {
  if (typeof value !== 'string') throw httpError(400, '请填写主题')
  const text = value.normalize('NFKC').trim().replace(/\s+/gu, ' ')
  if (!text || [...text].length > 150) throw httpError(400, '主题应为 1 至 150 个字')
  return text
}

export async function addDirection(tx, teamId: string, ownerId: string, input: unknown) {
  if (!ownerId) await tx.query('SELECT id FROM teams WHERE id=$1 FOR UPDATE', [teamId])
  const label=topicText(input), key=label.toLocaleLowerCase()
  const args=[teamId, ownerId]
  const {rows}=await tx.query('SELECT id, key, label, active FROM desk_hot_directions WHERE team_id=$1 AND owner_id=$2',args)
  const existing=rows.find(row=>row.key===key)
  if (existing) return {row:existing,created:false}
  if (rows.length>=maxTopics) throw httpError(422,'每个范围最多保存十二个主题')
  const {rows:[row]}=await tx.query(
    'INSERT INTO desk_hot_directions(team_id,owner_id,id,key,label) VALUES($1,$2,$3,$4,$5) '+
    'ON CONFLICT(team_id,owner_id,key) DO NOTHING RETURNING id,key,label,active',
    [...args,randomUUID(),key,label])
  return {row:row??(await tx.query(
    'SELECT id,key,label,active FROM desk_hot_directions WHERE team_id=$1 AND owner_id=$2 AND key=$3',[...args,key])).rows[0],
    created:Boolean(row)}
}

export async function hotDirectionTopics(db: any, actor: any) {
  const { rows } = await db.query(
    'SELECT id,owner_id AS "ownerId",label,active FROM desk_hot_directions WHERE team_id=$1 AND owner_id IN ($2,\'\') ORDER BY created_at,id',
    [actor.teamId, actor.id]
  )
  return { team: rows.filter(row => !row.ownerId), personal: rows.filter(row => row.ownerId === actor.id) }
}

function directionScope(value: unknown) {
  if (value !== 'team' && value !== 'personal') throw httpError(400, '请选择团队或个人方向')
  return value
}

function selectedTopics(state: any, scope: 'team' | 'personal', topic: unknown) {
  const active = state[scope].filter(row => row.active)
  if (!topic) return active
  const row = state[scope].find(row => row.id === topic)
  if (!row) throw httpError(404, '方向不可用')
  return row.active ? [row] : []
}

async function searchSelection(tx,actor,body) {
  const temporary=body.query!==undefined
  const scope=temporary?'personal':directionScope(body.scope)
  const owner=scope==='personal'?actor.id:''
  const single=Boolean(body.topic)
  const topics=temporary?[{id:'',label:topicText(body.query)}]:
    selectedTopics(await hotDirectionTopics(tx,actor),scope,body.topic)
  return {temporary,scope,owner,topics,single}
}

export function registerHotDirections(app: any, pool: any, config = {}) {
  app.get(prefix + '/topics', async req => hotDirectionTopics(pool, req.actor))
  app.put(prefix + '/topics', async req => transaction(pool, req, true, async (tx, actor) => {
    const scope = directionScope(req.body?.scope)
    if (scope === 'team' && actor.role !== 'admin') throw httpError(403, '只有管理员可以管理团队方向')
    const owner = scope === 'team' ? '' : actor.id
    const args = [actor.teamId, owner]
    if (req.body.id != null) {
      if (scope === 'team') await tx.query('SELECT id FROM teams WHERE id=$1 FOR UPDATE', [actor.teamId])
      if (typeof req.body.id !== 'string' || typeof req.body.active !== 'boolean') throw httpError(400, '方向或状态无效')
      const result = await tx.query(
        'UPDATE desk_hot_directions SET active=$4 WHERE team_id=$1 AND owner_id=$2 AND id=$3',
        [...args, req.body.id, req.body.active]
      )
      if (!result.rowCount) throw httpError(404, '方向不可用')
    } else await addDirection(tx,actor.teamId,owner,req.body.label)
    return hotDirectionTopics(tx, actor)
  }))

  app.get(prefix, async req => {
    const actor = req.actor
    const scope = directionScope(req.query.scope)
    const state = await hotDirectionTopics(pool, actor)
    const active = selectedTopics(state, scope, req.query.topic)
    const ids = active.map(row => row.id)
    const owner = scope === 'personal' ? actor.id : ''
    const { rows } = await pool.query(
      'SELECT item,topic_id FROM desk_hot_direction_results WHERE team_id=$1 AND owner_id=$2 AND (topic_id=ANY($3::text[]) OR ($4 AND topic_id=\'\')) ORDER BY observed_at DESC,source_key',
      [actor.teamId, owner, ids, scope === 'personal' && !req.query.topic]
    )
    const labels = new Map(active.map(row => [row.id, row.label]))
    const found = new Map<string, any>()
    const hidden=new Set(rows.filter(row=>row.item.screen?.relevance==='low').map(row=>canonicalHotUrl(row.item.url)))
    const visible=new Set(rows.filter(row=>row.item.screen?.relevance!=='low').map(row=>canonicalHotUrl(row.item.url)))
    const add = (entry: any, matchedTopic: unknown, audience: 'team' | 'personal') => {
      const key = canonicalHotUrl(entry.url) || entry.provider + ':' + entry.id
      if (entry.screen?.relevance==='low'||(hidden.has(key)&&!visible.has(key))) return
      const previous = found.get(key)
      if (previous) {
        if (matchedTopic && !previous.matchedTopics.includes(matchedTopic)) previous.matchedTopics.push(matchedTopic)
        return
      }
      found.set(key, { ...entry, audience, matchedTopics: matchedTopic ? [matchedTopic] : [] })
    }
    for (const row of rows) add(row.item, labels.get(row.topic_id), scope)
    const publicMatches = await Promise.all(active.map(async row => ({
      label: row.label,
      items: (await searchHotspots(pool, actor.teamId, { q: row.label })).items
    })))
    for (const group of publicMatches) for (const item of group.items) add(item, group.label, 'team')
    const query = typeof req.query.q === 'string' ? req.query.q.slice(0, 150).normalize('NFKC').trim().toLowerCase() : ''
    const items = [...found.values()].filter(item => !query ||
      [item.title, item.summary, item.source, ...(item.matchedTopics || [])]
        .filter(Boolean).join(' ').normalize('NFKC').toLowerCase().includes(query))
    return {items,...state,onlineConfigured:config.tavilyConfigured?.()??await tavilyConfigured(pool,actor.teamId),
      quota:await directionQuota(pool,actor),modelOnline:await hasPersonalTextModel(pool,actor),
      pendingScreen:rows.some(row=>row.item.searchId&&!row.item.screen)}
  })

  registerDirectionSearch(app,pool,prefix,searchSelection,config)
}
