import { allowedUsages, limits, needsPackage } from '../src/capability-rules.js'
import { materialCategories, materialCategory } from '../src/material-library.js'
import { list, transaction } from './core.ts'
import { failure } from './auth.ts'
import { teamClock, teamDay } from './team-time.ts'
import { materialRatingSample } from './visibility.ts'

const emptyStats = () => ({ratings:0,up:0,mid:0,downCounted:0,irrelevant:0,upvoters:new Set<string>(),share:null,
  uses:0,users:0,lastUsedAt:null})
const range = column => "($2::date IS NULL OR " + column + ">=($2::date::timestamp AT TIME ZONE t.timezone)) " +
  "AND ($3::date IS NULL OR " + column + "<(($3::date+1)::timestamp AT TIME ZONE t.timezone))"

export function materialApprovalShare({up,mid,downCounted}) {
  const denominator=up+mid+downCounted
  return denominator?up/denominator:null
}

export async function materialStats(db, teamId, { from = null, to = null, format = null, person = null } = {}) {
  const args = [teamId,from,to,format,person]
  const { rows:scores } = await db.query(
    "SELECT i.material_id, count(*)::int AS ratings,count(*) FILTER(WHERE i.rating='up')::int AS up," +
    "count(*) FILTER(WHERE i.rating='mid')::int AS mid," +
    "count(*) FILTER(WHERE i.rating='down' AND NOT ('不相关'=ANY(i.reasons)))::int AS down_counted," +
    "count(*) FILTER(WHERE i.rating IN ('mid','down') AND '不相关'=ANY(i.reasons))::int AS irrelevant," +
    "array_agg(DISTINCT e.author_id) FILTER(WHERE i.rating='up') AS upvoters " +
    "FROM desk_evaluation_items i JOIN desk_evaluations e ON e.team_id=i.team_id AND e.id=i.evaluation_id " +
    "JOIN teams t ON t.id=i.team_id LEFT JOIN desk_records r ON r.team_id=e.team_id AND r.id=e.artifact_id " +
    "WHERE i.team_id=$1 AND " + range('i.updated_at') +
    " AND ($4::text IS NULL OR r.data#>>'{making,format}'=$4) AND " +
    "($5::text IS NULL OR EXISTS(SELECT 1 FROM desk_material_origins($1,ARRAY[i.material_id]) o WHERE o.author_id=$5)) "+
    "GROUP BY i.material_id",args)
  const { rows:uses } = await db.query(
    "SELECT a.source_id,count(*)::int AS uses,count(DISTINCT a.actor_id)::int AS users,max(a.happened_at) AS last_used_at " +
    "FROM desk_activity a JOIN teams t ON t.id=a.team_id " +
    "LEFT JOIN desk_records r ON r.team_id=a.team_id AND r.id=a.draft_id " +
    "WHERE a.team_id=$1 AND a.metric='materialUses' AND " + range('a.happened_at') +
    " AND ($4::text IS NULL OR r.data#>>'{making,format}'=$4) AND ($5::text IS NULL OR a.owner_id=$5) GROUP BY a.source_id",args)
  const stats = new Map()
  for (const row of scores) {
    const counts={ratings:row.ratings,up:row.up,mid:row.mid,downCounted:row.down_counted}
    stats.set(row.material_id,{...emptyStats(),...counts,
      irrelevant:row.irrelevant,upvoters:new Set(row.upvoters ?? []),share:materialApprovalShare(counts)})
  }
  for (const row of uses) stats.set(row.source_id,{...(stats.get(row.source_id) ?? emptyStats()),
    uses:row.uses,users:row.users,lastUsedAt:row.last_used_at})
  return stats
}

const normal = value => (value ?? '').toLowerCase()
const text = (value,size) => typeof value === 'string' ? value.slice(0,size) : ''
function since(day, count) {
  const at = new Date(day+'T00:00:00Z')
  at.setUTCDate(at.getUTCDate() - count + 1)
  return at.toISOString().slice(0,10)
}

export async function recommendCandidates(db, actor, format, need, brief) {
  const clock = await teamClock(db,actor.teamId)
  const from = since(clock.today,limits.rankingWindowDays)
  const options = { from,to:clock.today,format }
  const stats = await materialStats(db,actor.teamId,options)
  const { rows:irrelevant } = await db.query(
    "SELECT i.material_id,count(*)::int AS n FROM desk_evaluation_items i " +
    "JOIN teams t ON t.id=i.team_id JOIN desk_evaluations e ON e.team_id=i.team_id AND e.id=i.evaluation_id " +
    "JOIN desk_records r ON r.team_id=e.team_id AND r.id=e.artifact_id " +
    "JOIN desk_records m ON m.team_id=i.team_id AND m.id=i.material_id AND m.version=i.material_version " +
    "WHERE i.team_id=$1 AND " + range('i.updated_at') + " AND r.data#>>'{making,format}'=$4 AND " +
    "i.rating IN ('mid','down') AND '不相关'=ANY(i.reasons) GROUP BY i.material_id",
    [actor.teamId,from,clock.today,format])
  const current = new Map(irrelevant.map(row=>[row.material_id,row.n]))
  const {items} = await list(db,actor,'material',{library:'1'})
  const subject = normal([brief,...Object.values(need?.known ?? {}).map((entry:any)=>entry.value)].join(' '))
  const terms = [...new Set(subject.split(/[\s，。；、!?！？]+/u).filter(word=>word.length>=2))]
  const newFrom = since(clock.today,limits.newMaterialDays)
  const candidates = []
  for (const row of items) {
    if (row.state!=='published' || row.archivedAt || !row.data.card?.formats?.includes(format) || row.flags.length) continue
    const {ratings:ratingCount,up,share,irrelevant:count} = stats.get(row.id) ?? emptyStats()
    const currentCount = current.get(row.id) ?? 0
    if (currentCount >= limits.irrelevantExclude && currentCount > up) continue
    const scenes = row.data.card.scenes ?? []
    const sceneHits = new Set(scenes.filter(scene=>subject.includes(normal(scene)))).size
    const keywords = new Set([
      ...terms.filter(term=>normal([row.title,row.data.summary,row.body,...row.tags].join(' ')).includes(term)),
      ...row.tags.filter(tag=>subject.includes(normal(tag))).map(normal)
    ]).size
    const kind = materialCategory(row.kind), files = row.data.attachments ?? []
    candidates.push({
      id:row.id,version:row.version,kind,title:text(row.title,180),summary:text(row.data.summary,500),
      scenes,notFor:text(row.data.card.notFor,500),usages:allowedUsages(kind,files),
      external:needsPackage(format,[{...row,kind}]).length>0,
      weight:sceneHits*3+keywords,ratingCount,up,share,irrelevant:count,
      newMaterial:row.materialUses===0 && sceneHits>0 &&
        teamDay(clock.zone,new Date(row.firstPublishedAt ?? row.createdAt))>=newFrom
    })
  }
  const byWeight=(a,b)=>b.weight-a.weight || a.id.localeCompare(b.id)
  candidates.sort(byWeight)
  const chosen = candidates.slice(0,limits.recommendCandidates)
  const cold = candidates.filter(item=>item.newMaterial)
  const desired = Math.min(limits.coldStartSlots,cold.length,limits.recommendCandidates)
  for (const item of cold) {
    if (chosen.filter(row=>row.newMaterial).length>=desired) break
    if (chosen.some(row=>row.id===item.id)) continue
    const replace = chosen.findLastIndex(row=>!row.newMaterial)
    if (chosen.length<limits.recommendCandidates) chosen.push(item)
    else if (replace>=0) chosen.splice(replace,1,item)
  }
  return chosen.sort(byWeight)
}


export async function materialRankings(db,actor,{kind='all',window='90'}={}) {
  if (kind!=='all' && !materialCategories.some(([id])=>id===kind)) throw failure(422,'素材分类无效')
  if (!['all','90'].includes(window)) throw failure(422,'请选择榜单的时间范围')
  const clock=await teamClock(db,actor.teamId)
  const from=window==='all'?null:since(clock.today,limits.rankingWindowDays)
  const [stats,{items},adjustments]=await Promise.all([
    materialStats(db,actor.teamId,{from,to:clock.today}),
    list(db,actor,'material',{library:'1'}),
    db.query("SELECT material_id,op FROM desk_ranking_adjustments WHERE team_id=$1 AND revoked_at IS NULL",[actor.teamId])
  ])
  const byMaterial=new Map()
  for (const row of adjustments.rows) {
    if (!byMaterial.has(row.material_id)) byMaterial.set(row.material_id,new Set())
    byMaterial.get(row.material_id).add(row.op)
  }
  const eligible=items.filter(row=>row.state==='published' && !row.archivedAt && !row.flags.some(flag=>flag.flag==='broken') &&
    (kind==='all'||kind===materialCategory(row.kind)))
  const entry=(row,showTopScores=false)=>{
    const measured=stats.get(row.id)??emptyStats()
    const adjustments=byMaterial.get(row.id)
    const {up,share,uses,users,lastUsedAt}=measured
    return {id:row.id,kind:materialCategory(row.kind),title:row.title,authorId:row.authorId,version:row.version,
      untested:row.data.untested!==false,flags:row.flags.map(mark=>mark.flag),uses,users,lastUsedAt,
      ...(showTopScores ? {up,share} : materialRatingSample(measured.ratings,{up,share})),
      promoted:!!adjustments?.has('promote')}
  }
  const top=eligible.filter(row=>Number(stats.get(row.id)?.upvoters.size??0)>=limits.topMinUpvoters &&
    !byMaterial.get(row.id)?.has('demote')).map(row=>entry(row,true))
    .sort((a,b)=>Number(b.promoted)-Number(a.promoted) || b.up-a.up || (b.share??-1)-(a.share??-1) ||
      (b.lastUsedAt?Date.parse(b.lastUsedAt):0)-(a.lastUsedAt?Date.parse(a.lastUsedAt):0) || a.id.localeCompare(b.id))
  const topIds=new Set(top.map(row=>row.id))
  const newFrom=since(clock.today,limits.newMaterialDays)
  const trials=eligible.filter(row=>!topIds.has(row.id) && (byMaterial.get(row.id)?.has('trial') ||
    teamDay(clock.zone,new Date(row.firstPublishedAt??row.createdAt))>=newFrom)).map(row=>entry(row))
  return {kind,window,top,trials}
}

export function registerRankings(app,pool) {
  app.get('/v1/teams/:teamId/materials/rankings',req=>transaction(pool,req,false,(tx,actor)=>materialRankings(tx,actor,req.query)))
}
