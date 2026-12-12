import { randomUUID } from 'node:crypto'
import { limits, reasonTags } from '../src/capability-rules.js'
import { failure } from './auth.ts'
import { artifactLikes, find, transaction } from './core.ts'
import { anonymize, canSeeRestricted, materialRatingSample } from './visibility.ts'

const root='/v1/teams/:teamId'
const scores=new Set(['up','mid','down'])
const recommendationOptions=['fit','partial','unfit']
const flagReasons={
  stale:['过时或有错','说明看不懂'],
  broken:['用不了']
}
const equal=(left,right)=>JSON.stringify(left)===JSON.stringify(right)

function materialRefs(artifact) {
  return [...new Map((artifact.data.materials??[]).map(ref=>[ref.id,ref])).values()]
}

async function ownEvaluation(tx,actor,artifactId) {
  const {rows:[evaluation]}=await tx.query(
    'SELECT * FROM desk_evaluations WHERE team_id=$1 AND artifact_id=$2 AND author_id=$3',
    [actor.teamId,artifactId,actor.id])
  if (!evaluation) return null
  const {rows:items}=await tx.query(
    "SELECT material_id AS \"materialId\",material_version AS \"materialVersion\",rating,reasons " +
    "FROM desk_evaluation_items WHERE team_id=$1 AND evaluation_id=$2 ORDER BY material_id",
    [actor.teamId,evaluation.id])
  return {id:evaluation.id,version:evaluation.version,recommendation:evaluation.recommendation,body:evaluation.body,
    restricted:evaluation.restricted,targetMaterialIds:evaluation.target_material_ids,items,
    createdAt:evaluation.created_at,scoresUpdatedAt:evaluation.scores_updated_at,textUpdatedAt:evaluation.text_updated_at}
}

function evaluate(input,refs,entry) {
  const byId=new Map(refs.map(ref=>[ref.id,ref]))
  if (!Array.isArray(input?.items)||input.items.length!==refs.length ||
      new Set(input.items.map(item=>item?.materialId)).size!==refs.length) throw failure(422,'请给本次用到的每条素材各评一次')
  const items=input.items.map(item=>{
    const ref=byId.get(item?.materialId), reasons=item?.reasons??[]
    if (!ref || !scores.has(item.rating) || !Array.isArray(reasons) || reasons.some(reason=>!reasonTags.includes(reason)) ||
        (item.rating==='up' && reasons.length>0)) throw failure(422,'请选择有效的素材评分和原因')
    if (item.materialVersion!==undefined && item.materialVersion!==ref.version)
      throw failure(409,'本次使用的素材版本已变化，请重新读取')
    return {materialId:ref.id,materialVersion:ref.version,rating:item.rating,
      reasons:reasonTags.filter(reason=>reasons.includes(reason))}
  }).sort((a,b)=>a.materialId<b.materialId?-1:a.materialId>b.materialId?1:0)
  const recommendation=input.recommendation??null
  if (entry==='ai'?!recommendationOptions.includes(recommendation):recommendation!==null)
    throw failure(422,entry==='ai'?'请评价推荐的素材是否合适':'本次没有 AI 素材推荐')
  const body=input.body??''
  if (typeof body!=='string'||body.length>6000) throw failure(422,'评价文字最多 6000 字')
  if (input.restricted!==undefined && typeof input.restricted!=='boolean') throw failure(422,'可见范围无效')
  const restricted=input.restricted===true
  const targets=input.targetMaterialIds??[]
  if (!Array.isArray(targets)||targets.some(id=>typeof id!=='string'||!byId.has(id))||(restricted&&!targets.length))
    throw failure(422,'请从本次用到的素材里选择至少一个对象')
  return {items,recommendation,body,restricted,targetMaterialIds:restricted?[...new Set(targets)].sort():[]}
}

async function currentMaterialVersions(tx,actor,items) {
  if (!items.length) return new Map()
  const {rows}=await tx.query("SELECT id,version FROM desk_records WHERE team_id=$1 AND kind='material' AND id=ANY($2::text[]) "+
    "ORDER BY id FOR UPDATE",[actor.teamId,items.map(item=>item.materialId)])
  return new Map(rows.map(row=>[row.id,row.version]))
}

async function raiseFlags(tx,actor,changedItems,current) {
  for (const item of changedItems) {
    if (current.get(item.materialId)!==item.materialVersion) continue
    for (const [flag,reasons] of Object.entries(flagReasons)) {
      if (!item.reasons.some(reason=>reasons.includes(reason))) continue
      await tx.query("INSERT INTO desk_material_flags(team_id,id,material_id,flag,material_version,raised_by_kind) "+
        "VALUES($1,$2,$3,$4,$5,'evaluation') ON CONFLICT DO NOTHING",
        [actor.teamId,randomUUID(),item.materialId,flag,item.materialVersion])
    }
  }
}

async function saveEvaluation(tx,actor,artifact,input) {
  const previous=await ownEvaluation(tx,actor,artifact.id)
  if (previous ? previous.version!==input?.version : input?.version!==undefined)
    throw failure(409,'评价已更新，请重新读取')
  const next=evaluate(input,materialRefs(artifact),artifact.data.making?.entry)
  const currentItems=new Map((previous?.items??[]).map(item=>[item.materialId,item]))
  const changedItems=next.items.filter(item=>!equal(currentItems.get(item.materialId),item))
  const removedItems=(previous?.items??[]).filter(item=>!next.items.some(candidate=>candidate.materialId===item.materialId))
  const scoreChanged=!!(changedItems.length||removedItems.length||next.recommendation!==previous?.recommendation)
  const textChanged=!previous || previous.body!==next.body || previous.restricted!==next.restricted ||
    !equal(previous.targetMaterialIds,next.targetMaterialIds)
  const id=previous?.id??randomUUID()
  const hasText=next.body.trim().length>0
  if (previous && !scoreChanged && !textChanged) return previous
  if (previous) {
    const changed=[...(scoreChanged?['scores']:[]),...(textChanged?['text']:[])]
    await tx.query('INSERT INTO desk_evaluation_history(team_id,evaluation_id,version,snapshot,changed) VALUES($1,$2,$3,$4::jsonb,$5)',
      [actor.teamId,id,previous.version,JSON.stringify(previous),changed])
    await tx.query("UPDATE desk_evaluations SET recommendation=$3,body=$4,restricted=$5,target_material_ids=$6," +
      "version=version+1,scores_updated_at=CASE WHEN $7 THEN now() ELSE scores_updated_at END," +
      "text_updated_at=CASE WHEN $8 THEN now() ELSE text_updated_at END,"+
      "first_text_at=CASE WHEN $9 THEN coalesce(first_text_at,now()) ELSE first_text_at END WHERE team_id=$1 AND id=$2",
      [actor.teamId,id,next.recommendation,next.body,next.restricted,next.targetMaterialIds,scoreChanged,textChanged,hasText])
  } else {
    await tx.query("INSERT INTO desk_evaluations(team_id,id,artifact_id,author_id,recommendation,body,restricted,target_material_ids,first_text_at) "+
      "VALUES($1,$2,$3,$4,$5,$6,$7,$8,CASE WHEN $9 THEN now() END)",
      [actor.teamId,id,artifact.id,actor.id,next.recommendation,next.body,next.restricted,next.targetMaterialIds,hasText])
  }
  const current=await currentMaterialVersions(tx,actor,changedItems)
  for (const item of changedItems) await tx.query(
    "INSERT INTO desk_evaluation_items(team_id,evaluation_id,material_id,material_version,rating,reasons,rated_current) VALUES($1,$2,$3,$4,$5,$6,$7) "+
    "ON CONFLICT (team_id,evaluation_id,material_id) DO UPDATE SET material_version=excluded.material_version,"+
    "rating=excluded.rating,reasons=excluded.reasons,rated_current=excluded.rated_current,updated_at=now()",
    [actor.teamId,id,item.materialId,item.materialVersion,item.rating,item.reasons,current.get(item.materialId)===item.materialVersion])
  if (removedItems.length) await tx.query("DELETE FROM desk_evaluation_items WHERE team_id=$1 AND evaluation_id=$2 AND material_id=ANY($3::text[])",
    [actor.teamId,id,removedItems.map(item=>item.materialId)])
  await raiseFlags(tx,actor,changedItems,current)
  return ownEvaluation(tx,actor,artifact.id)
}

export async function oldMaterialFeedback(db,actor) {
  const {rows}=await db.query("SELECT DISTINCT m.id,m.title,i.material_version,i.updated_at FROM desk_evaluation_items i " +
    "JOIN desk_records m ON m.team_id=i.team_id AND m.id=i.material_id " +
    "WHERE i.team_id=$1 AND m.author_id=$2 AND m.kind='material' AND m.archived_at IS NULL AND NOT i.rated_current " +
    "AND i.reasons && $3::text[] ORDER BY i.updated_at DESC,m.id",
    [actor.teamId,actor.id,Object.values(flagReasons).flat()])
  return rows.map(row=>({materialId:row.id,title:row.title,materialVersion:row.material_version,updatedAt:row.updated_at}))
}

async function materialReviews(tx,actor,material) {
  const {rows:ratings}=await tx.query(
    'SELECT rating,reasons FROM desk_evaluation_items WHERE team_id=$1 AND material_id=$2',
    [actor.teamId,material.id])
  const counts=materialRatingSample(ratings.length,anonymize(ratings,row=>row))
  const {rows:notes}=await tx.query("SELECT f.id,f.author_id,f.body,f.created_at AS at,f.restricted,f.version, "+
    "coalesce(nullif(m.display_name,''),f.author_id) AS author FROM desk_material_feedback f "+
    "LEFT JOIN team_members m ON m.team_id=f.team_id AND m.user_id=f.author_id WHERE f.team_id=$1 AND f.material_id=$2",
    [actor.teamId,material.id])
  const {rows:comments}=await tx.query(
    "SELECT e.id,e.artifact_id,e.author_id,e.body,e.text_updated_at AS at,e.restricted,r.title,r.version, "+
    "coalesce(nullif(m.display_name,''),e.author_id) AS author,"+
    "ARRAY(SELECT DISTINCT t.author_id FROM desk_records t WHERE t.team_id=e.team_id AND t.kind='material' "+
    "AND t.id=ANY(e.target_material_ids)) AS target_authors "+
    "FROM desk_evaluations e JOIN desk_records r ON r.team_id=e.team_id AND r.id=e.artifact_id "+
    "LEFT JOIN team_members m ON m.team_id=e.team_id AND m.user_id=e.author_id "+
    "WHERE e.team_id=$1 AND btrim(e.body)<>'' AND ("+
      "(e.restricted AND $2=ANY(e.target_material_ids)) OR "+
      "(NOT e.restricted AND EXISTS(SELECT 1 FROM desk_evaluation_items i WHERE i.team_id=e.team_id "+
       "AND i.evaluation_id=e.id AND i.material_id=$2)))",[actor.teamId,material.id])
  const use=(row,kind,targetAuthorIds)=>canSeeRestricted(actor,{teamId:actor.teamId,authorId:row.author_id,
    restricted:row.restricted,targetAuthorIds})?{
      source:{kind,id:row.id, ...(kind==='feedback'&&{materialId:material.id})},
      authorId:row.author_id,author:row.author,body:row.body,createdAt:row.at,restricted:row.restricted,
      artifact:kind==='evaluation'?{id:row.artifact_id,title:row.title,version:row.version}:null,
      ...(kind==='feedback'&&{materialVersion:row.version})
    }:null
  const items=[...notes.map(row=>use(row,'feedback',[material.author_id])),
    ...comments.map(row=>use(row,'evaluation',row.target_authors))].filter(Boolean)
    .sort((a,b)=>new Date(b.createdAt).getTime()-new Date(a.createdAt).getTime()||a.source.id.localeCompare(b.source.id))
  return {counts,items}
}

export function registerEvaluations(app,pool) {
  const path=root+'/artifacts/:id/evaluation'
  app.get(path,req=>transaction(pool,req,false,async(tx,actor)=>{
    const artifact=await find(tx,actor,'artifact',req.params.id)
    if (artifact.author_id!==actor.id) throw failure(403,'只有成品作者可以读取本人的评价')
    return {entry:artifact.data.making?.entry??null,materials:materialRefs(artifact),
      evaluation:await ownEvaluation(tx,actor,artifact.id)}
  }))
  app.put(path,req=>transaction(pool,req,true,async(tx,actor)=>{
    const artifact=await find(tx,actor,'artifact',req.params.id,{lock:true})
    return saveEvaluation(tx,actor,artifact,req.body)
  }))
  app.get(root+'/materials/:id/reviews',req=>transaction(pool,req,false,async(tx,actor)=>{
    const material=await find(tx,actor,'material',req.params.id)
    return materialReviews(tx,actor,material)
  }))

  for (const method of ['POST','DELETE']) app.route({
    method,url:root+'/artifacts/:id/like',
    handler:req=>transaction(pool,req,true,async(tx,actor)=>{
      const artifact=await find(tx,actor,'artifact',req.params.id)
      if (method==='POST') {
        if (artifact.author_id===actor.id) throw failure(422,'不能给自己的成品点赞')
        await tx.query('INSERT INTO desk_artifact_likes(team_id,artifact_id,user_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',
          [actor.teamId,artifact.id,actor.id])
      } else await tx.query('DELETE FROM desk_artifact_likes WHERE team_id=$1 AND artifact_id=$2 AND user_id=$3',
        [actor.teamId,artifact.id,actor.id])
      return artifactLikes(tx,actor.teamId,artifact.id)
    })
  })
}
