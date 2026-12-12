import { randomUUID } from 'node:crypto'
import { limits } from '../src/capability-rules.js'
import { failure } from './auth.ts'
import { demandFields } from './demands.ts'
import { materialScoreTotals } from './review-stats.ts'
import { pointSources, pointSource, reviewPoints } from './review-issues.ts'
import { referenceKey, reviewReferences, sourceKey, sourcesByKey, sourceVisible } from './review-sources.ts'
import { runTask } from './task-runner.ts'
import { hasNamedScore } from './visibility.ts'

const trimmed=(value,max)=>typeof value==='string'&&value.trim()&&value.length<=max?value.trim():null
const pointTypes=new Set(['strength','problem','suggestion','missing'])
const dailyActionNames={'remind-author':'提醒作者修改','flag-broken':'标记疑似失效','record-missing':'记录缺失需求'}
const dailyActions=new Set(Object.keys(dailyActionNames))
const dailyActionCodes=new Map(Object.entries(dailyActionNames).map(([code,name])=>[name,code]))
const typedTarget=target=>typeof target==='string'?{kind:target,id:''}:target
const targetKinds=new Set(['material','recommendation','direction','personal-direction','ranking','workflow'])
const priorityWords=/过时|有错|用不了|不可用|失效/u

export function plannedDailyCalls(textCount) {
  return 2*(Math.ceil(textCount/limits.evaluationBatch)+1)
}

export async function reviewAudience(db,teamId) {
  const {rows:members}=await db.query(`SELECT user_id AS id,display_name AS name,role
    FROM team_members WHERE team_id=$1 AND active ORDER BY user_id`,[teamId])
  return {names:members.flatMap(row=>[row.id,row.name]),admin:members.find(row=>row.role==='admin')?.id??''}
}

export async function verifyCurrentSources(db,actor,rows,{publicOnly=false}={}) {
  if (!rows.length) return
  if (publicOnly) {
    const keyed=await reviewReferences(db,actor.teamId,rows)
    if (rows.some(ref=>keyed.get(referenceKey(ref))?.restricted!==false))
      throw failure(409,'复盘原话或可见范围已经变化，请重新运行')
    return
  }
  const keyed=await sourcesByKey(db,actor.teamId,rows)
  if (rows.some(row=>{
    const latest=keyed.get(sourceKey(row))
    return !latest || latest.version!==row.version || !sourceVisible(actor,latest)
  })) throw failure(409,'复盘原话或可见范围已经变化，请重新运行')
}

async function textReferences(db,teamId,rows) {
  const ids=[...new Set(rows.flatMap(row=>(Array.isArray(row.materials)?row.materials:[]).map(ref=>ref.id)).filter(Boolean))]
  const {rows:materials}=await db.query(
    "SELECT id,title,author_id FROM desk_records WHERE team_id=$1 AND kind='material' AND id=ANY($2::text[])",
    [teamId,ids])
  const {rows:directions}=await db.query(
    "SELECT id,owner_id,label FROM desk_hot_directions WHERE team_id=$1 ORDER BY created_at,id",[teamId])
  return {materials:new Map(materials.map(row=>[row.id,row])),directions:new Map(directions.map(row=>[row.id,row])),
    totals:await materialScoreTotals(db,teamId,ids)}
}

function checkPoint(row,sources,refs,names) {
  const source=sources.get(row?.textId), target=typedTarget(row?.target)
  const quote=row?.quote
  if (!source || !targetKinds.has(target?.kind) || typeof target.id!=='string' || target.id.length>200 ||
      !pointTypes.has(row.type) || typeof row.specific!=='boolean' || !trimmed(quote,1000) ||
      !source.body.includes(quote) || hasNamedScore(quote,names)) return null
  if (target.kind==='material' && !(source.materials??[]).some(ref=>ref.id===target.id && refs.materials.has(ref.id))) return null
  if (target.kind==='direction' && target.id && refs.directions.get(target.id)?.owner_id!=='') return null
  if (target.kind==='personal-direction' && target.id && refs.directions.get(target.id)?.owner_id!==source.author_id) return null
  if (target.kind==='ranking' && target.id && !refs.materials.has(target.id)) return null
  return {id:randomUUID(),source,target,type:row.type,quote,specific:row.specific,urgent:priorityWords.test(quote)}
}

async function reviewText(pool,actor,context,onInvoke,rows,audience) {
  const refs=await textReferences(pool,actor.teamId,rows)
  const points=[]
  for (let offset=0;offset<rows.length;offset+=limits.evaluationBatch) {
    const batch=rows.slice(offset,offset+limits.evaluationBatch)
    const sources=new Map(batch.map((row,index)=>['E'+(index+1),row]))
    const evidence=[...sources].map(([id,row])=>({id,label:'评价文字',text:row.body,
      source:{kind:row.kind,id:row.id,version:row.version,field:'body'}}))
    const texts=[...sources].map(([id,row])=>({id,
      materials:(row.materials??[]).flatMap(({id,title})=>{
        const material=refs.materials.get(id), totals=refs.totals[id]
        return material?[{id,title:title||material.title,scores:{up:totals?.up??0,mid:totals?.mid??0,down:totals?.down??0}}]:[]
      })
    }))
    const result=await runTask(pool,actor,'T10','main',{...context,evidence,
      payload:{texts,targets:[...targetKinds],pointTypes:[...pointTypes]},
      onInvoke:()=>onInvoke(batch),
      validate(raw) {
        const items=Array.isArray(raw.points)?raw.points.map(point=>checkPoint(point,sources,refs,audience.names)).filter(Boolean):[]
        const distinct=[...new Map(items.map(item=>[JSON.stringify([sourceKey(item.source),item.target,item.type,item.quote]),item])).values()]
        return {ok:distinct.length>0,value:distinct}
      }})
    points.push(...result.value)
  }
  return {points,refs}
}

function grouping(points) {
  const groups=new Map()
  for (const point of points) {
    const key=JSON.stringify([point.target.kind,point.target.id,point.type])
    if (!groups.has(key)) groups.set(key,{target:point.target,type:point.type,points:[]})
    groups.get(key).points.push(point)
  }
  return [...groups.values()].map(group=>({...group,
    urgent:group.points.some(point=>point.urgent),specific:group.points.some(point=>point.specific),
    people:new Set(group.points.map(point=>point.source.author_id)).size
  })).sort((a,b)=>Number(b.urgent)-Number(a.urgent)||Number(b.specific)-Number(a.specific)||b.people-a.people)
}

function summaryFields(raw,names) {
  const summary=trimmed(raw?.summary,300), digest=trimmed(raw?.digest,150)
  return summary&&digest&&!hasNamedScore(summary,names)&&!hasNamedScore(digest,names)?{summary,digest}:null
}

// Evidence numbers such as "（依据：E1、E3）" are citations, not statistics; drop them before the no-digit check.
function withoutEvidenceIds(text) {
  if (typeof text!=='string') return text
  const ids=String.raw`E\d+(?:\s*[、,，和及]\s*E\d+)*`
  return text.replace(new RegExp(String.raw`[（(]\s*(?:依据|见|来源)?\s*[：:]?\s*`+ids+String.raw`\s*[）)]`,'gu'),'')
    .replace(new RegExp(String.raw`(?:依据|见)\s*[：:]?\s*`+ids,'gu'),'').replace(new RegExp(ids,'gu'),'').trim()
}

function withStatReferences(text,stats) {
  if (typeof text!=='string') return null
  const reference=/\{\{([a-zA-Z][a-zA-Z0-9.]{0,100})\}\}/gu
  if (/[\p{Nd}]|\{\{|\}\}/u.test(text.replace(reference,''))) return null
  let valid=true
  const resolved=text.replace(reference,(_match,path)=>{
    let value=stats, known=true
    for (const key of path.split('.')) {
      known=Boolean(value)&&typeof value==='object'&&Object.hasOwn(value,key)
      value=known?value[key]:null
    }
    // A real statistic without a value this period reads as 暂无数据; an invented path still fails.
    if (typeof value==='number'&&Number.isFinite(value)) return String(value)
    if (known&&(value===null||typeof value==='object')) return '暂无数据'
    valid=false
    return ''
  })
  return valid?resolved:null
}

function dailyResult(raw,points,names) {
  const fields=summaryFields(raw,names)
  if (!fields||!Array.isArray(raw.issues)) return null
  // Each issue must point at known public points; one the model cannot tie to them is dropped, not the whole review.
  const known=new Map(points.map(point=>[point.id,point])), used=new Set(),issues=[]
  for (const item of raw.issues) {
    const title=trimmed(item?.title,200), action=dailyActionCodes.get(item?.action)??item?.action
    if (!title||hasNamedScore(title,names)||!dailyActions.has(action)||
        !Array.isArray(item.pointIds)||!item.pointIds.length||new Set(item.pointIds).size!==item.pointIds.length) continue
    const linked=item.pointIds.map(id=>used.has(id)?undefined:known.get(id))
    if (linked.some(point=>!point)) continue
    if (linked.some(point=>point.target.kind!==linked[0].target.kind||point.target.id!==linked[0].target.id)) continue
    if (action==='flag-broken'&&linked[0].target.kind!=='material') continue
    if (action==='record-missing') {
      const missing=linked.find(point=>point.type==='missing')
      if (!missing) continue
      try { demandFields(missing.quote) } catch { continue }
    }
    for (const point of linked) used.add(point.id)
    issues.push({title,points:linked,action,target:linked[0].target,restricted:false})
  }
  return {...fields,issues}
}

function restrictedIssue(point,refs) {
  const type={strength:'优点',problem:'问题',suggestion:'建议',missing:'需求'}
  const title=refs.materials.get(point.target.id)?.title || refs.directions.get(point.target.id)?.label || point.source.parent_title
  return {title:(title.slice(0,150)+'：有人反馈'+type[point.type]+'（受限）'),points:[point],
    action:'remind-author',target:point.target,restricted:true}
}

export async function runDailyReview(pool,actor,context,onInvoke,claim) {
  const audience=await reviewAudience(pool,actor.teamId)
  const {points,refs}=await reviewText(pool,actor,context,onInvoke,claim.texts,audience)
  const publicPoints=points.filter(point=>!point.source.restricted && point.target.kind!=='personal-direction')
  const publicGroups=grouping(publicPoints).map(({points,...group})=>({...group,
    points:points.map(({id,quote,specific})=>({id,quote,specific}))}))
  const result=await runTask(pool,actor,'T11','main',{...context,
    evidence:[{id:'E1',label:'程序统计',text:JSON.stringify(claim.stats)},
      {id:'E2',label:'公开评价观点',text:JSON.stringify(publicGroups)}],
    payload:{actions:dailyActionNames},
    onInvoke:()=>onInvoke(publicPoints.map(point=>point.source),{publicOnly:true}),
    validate(raw) {
      const value=dailyResult(raw,publicPoints,audience.names)
      return {ok:Boolean(value),value}
    }})
  const privateIssues=points.filter(point=>point.source.restricted||point.target.kind==='personal-direction')
    .map(point=>restrictedIssue(point,refs))
  return {...result.value,issues:[...result.value.issues,...privateIssues],points,refs,admin:audience.admin,
    publicSources:publicPoints.map(({source:{kind,id,version},quote})=>({kind,id,version,quote}))}
}

const proposalKinds={
  week:new Set(['ranking','direction','recommend','keep']),
  month:new Set(['retain','revert','task-card','dev-suggestion','keep']),
  year:new Set(['direction','dev-suggestion','keep'])
}

function periodResult(raw,level,points,directions,names,stats) {
  const fields=summaryFields({summary:withStatReferences(withoutEvidenceIds(raw?.summary),stats),
    digest:withStatReferences(withoutEvidenceIds(raw?.digest),stats)},names)
  if (!fields||!Array.isArray(raw.proposals)||raw.proposals.length>30||
      !Array.isArray(raw.personalIssues)||raw.personalIssues.length>30) return null
  // A proposal, personal issue or missing-need pointer that fails its checks is skipped; the review itself stands.
  const knownPoints=new Map(points.map(point=>[point.id,point])), proposals=[], personal=[], missing=[]
  const knownMetrics=new Set(Object.keys(stats.metrics))
  for (const item of raw.proposals) {
    const problem=trimmed(item?.problem,2000), expected=trimmed(item?.expected,1200)
    const target=item?.target, beforeAfter=item?.beforeAfter
    if (!proposalKinds[level].has(item?.kind)||!problem||!expected||!target||typeof target!=='object'||Array.isArray(target)
        ||!beforeAfter||typeof beforeAfter!=='object'||Array.isArray(beforeAfter)||JSON.stringify(beforeAfter).length>6000
        ||![problem,expected,JSON.stringify(beforeAfter)].every(text=>!hasNamedScore(text,names))
        ||!(knownMetrics.has(item.checkMetric)||item.kind==='keep'&&item.checkMetric==='')) continue
    if (!Array.isArray(item.quotes)||item.quotes.length>25||(!item.quotes.length&&item.kind!=='keep')) continue
    const selected=item.quotes.map(quote=>{
      const point=knownPoints.get(typeof quote==='string'?quote:quote?.pointId)
      return !point || typeof quote==='object' && quote.text!==undefined && quote.text!==point.quote ? null : point
    })
    if (selected.includes(null)) continue
    const unique=[...new Map(selected.map(point=>[point.id,point])).values()]
    const quotes=unique.map(point=>({id:point.id,text:point.quote,source:pointSource(point)}))
    const people=new Set(unique.map(point=>point.author_id)).size
    const mentions=new Set(unique.map(point=>sourceKey(pointSource(point)))).size
    proposals.push({kind:item.kind,target,problem,expected,beforeAfter,quotes,people,mentions,checkMetric:item.checkMetric})
  }
  for (const item of raw.personalIssues) {
    const direction=directions.get(item?.directionId)
    const title=trimmed(item?.title,200)
    if (!direction?.owner_id || !title || hasNamedScore(title,names)) continue
    personal.push({title,to:direction.owner_id,target:{kind:'personal-direction',id:direction.id},action:'remind-author',
      points:[],restricted:true})
  }
  const wanted=raw.missingPointIds??[]
  if (!Array.isArray(wanted)||wanted.length>30) return null
  for (const id of new Set(wanted)) {
    const point=knownPoints.get(id)
    if (point?.point_type!=='missing') continue
    try { missing.push(demandFields(point.quote).body) } catch { continue }
  }
  return {...fields,proposals,personal,missing}
}

export async function runPeriodReview(pool,actor,context,onInvoke,claim,validateTargets) {
  const audience=await reviewAudience(pool,actor.teamId)
  const {rows:period}=await pool.query(`SELECT id FROM desk_reviews WHERE team_id=$1 AND level='day'
    AND status='done' AND period_key BETWEEN $2 AND $3`,[actor.teamId,claim.range.from,claim.range.to])
  const selected=new Set(period.map(row=>row.id))
  const points=(await reviewPoints(pool,actor.teamId)).filter(point=>selected.has(point.review_id))
  const sources=await pointSources(pool,actor.teamId,points)
  const allowed=points.filter(point=>point.target_kind!=='personal-direction' &&
    sources.get(referenceKey(pointSource(point)))?.restricted===false)
  const {rows:directions}=await pool.query(
    "SELECT id,label,owner_id FROM desk_hot_directions WHERE team_id=$1 AND owner_id IN ('',$2) ORDER BY created_at,id",
    [actor.teamId,actor.id])
  const byDirection=new Map(directions.map(row=>[row.id,row]))
  const stats=claim.stats
  const publicSources=[...allowed.map(pointSource),
    ...claim.lower.flatMap(row=>row.sources),...claim.verificationSources]
  const evidence=[
    {id:'E1',label:'本期统计',text:JSON.stringify(stats)},
    {id:'E2',label:'下一级复盘线索',text:JSON.stringify(claim.lower.map(({periodKey,digest})=>({periodKey,digest})))},
    {id:'E3',label:'非受限观点',text:JSON.stringify(allowed.map(({id,quote,target_kind:kind,target_id:idTarget,point_type:type})=>
      ({id,quote,target:{kind,id:idTarget},type})))}
  ]
  const result=await runTask(pool,actor,'T12','main',{...context,evidence,
    payload:{level:claim.level,range:claim.range,proposalKinds:[...proposalKinds[claim.level]],
      directions:directions.map(({id,label,owner_id})=>({id,label,kind:owner_id?'personal-direction':'direction'})),
      ...(claim.personalDirectionEffects&&{personalDirectionEffects:claim.personalDirectionEffects}),
      ...(claim.adminRun&&{restrictedIssueCount:claim.restrictedIssueCount})},
    onInvoke:()=>onInvoke(publicSources,{publicOnly:true}),
    validate(raw) {
      const value=periodResult(raw,claim.level,allowed,byDirection,audience.names,stats)
      return {ok:Boolean(value),value}
    }})
  // Targets are checked against the database one proposal at a time; a proposal with an unusable target is dropped.
  const proposals=[]
  for (const proposal of result.value.proposals) {
    try {
      await validateTargets(pool,actor,[proposal])
      proposals.push(proposal)
    } catch (error) {
      if (error?.statusCode!==422 && error?.statusCode!==404) throw error
    }
  }
  return {...result.value,proposals,publicSources}
}
