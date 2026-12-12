import { failure } from './auth.ts'
import { transaction } from './core.ts'
import { canSeeRestricted } from './visibility.ts'

const endpoint='/v1/teams/:teamId/review-sources'
export const sourceKinds=new Set(['evaluation','feedback','comment'])
export const sourceKey=({kind,id})=>kind+':'+id
export const referenceKey=({kind,id,version,quote,pointId})=>JSON.stringify([kind,id,version,quote,pointId])
export const pointReference=point=>({kind:point.source_kind,id:point.source_id,version:point.source_version,
  quote:point.quote,pointId:point.id})

const sourceQuery=`WITH source AS (
  SELECT 'evaluation' AS kind,e.team_id,e.id,e.author_id,e.body,e.restricted,e.text_updated_at AS written_at,
    coalesce((SELECT max(h.version)+1 FROM desk_evaluation_history h
      WHERE h.team_id=e.team_id AND h.evaluation_id=e.id AND 'text'=ANY(h.changed)),1) AS version,
    'artifact' AS parent_kind,r.id AS parent_id,r.title AS parent_title,r.version AS parent_version,
    coalesce(r.data->'materials','[]'::jsonb) AS materials,
    ARRAY(SELECT DISTINCT m.author_id FROM desk_records m WHERE m.team_id=e.team_id
      AND m.kind='material' AND m.id=ANY(e.target_material_ids)) AS target_authors
  FROM desk_evaluations e JOIN desk_records r ON r.team_id=e.team_id AND r.id=e.artifact_id AND r.kind='artifact'
  WHERE e.team_id=$1 AND ($2::text[] IS NULL OR e.id=ANY($2))
  UNION ALL
  SELECT 'feedback',f.team_id,f.id,f.author_id,f.body,f.restricted,f.created_at,f.version,
    'material',r.id,r.title,r.version,jsonb_build_array(jsonb_build_object('id',r.id,'title',r.title)),
    ARRAY[r.author_id]
  FROM desk_material_feedback f JOIN desk_records r ON r.team_id=f.team_id AND r.id=f.material_id AND r.kind='material'
  WHERE f.team_id=$1 AND ($2::text[] IS NULL OR f.id=ANY($2))
  UNION ALL
  SELECT 'comment',c.team_id,c.id,c.author_id,c.body,c.restricted,c.created_at,c.version,
    'artifact',r.id,r.title,r.version,coalesce(r.data->'materials','[]'::jsonb),ARRAY[r.author_id]
  FROM desk_artifact_comments c JOIN desk_records r ON r.team_id=c.team_id AND r.id=c.artifact_id AND r.kind='artifact'
  WHERE c.team_id=$1 AND ($2::text[] IS NULL OR c.id=ANY($2))
)
SELECT s.*,coalesce(nullif(m.display_name,''),s.author_id) AS author
FROM source s LEFT JOIN team_members m ON m.team_id=s.team_id AND m.user_id=s.author_id
WHERE s.body~'[^[:space:]]' ORDER BY s.written_at,s.kind,s.id`

export function viewSource(row) {
  return {kind:row.kind,id:row.id,version:row.version,body:row.body,authorId:row.author_id,
    author:row.author,restricted:row.restricted,writtenAt:row.written_at,
    parent:{kind:row.parent_kind,id:row.parent_id,title:row.parent_title,version:row.parent_version}}
}

export function sourceVisible(actor,row) {
  return row ? canSeeRestricted(actor,{teamId:row.team_id,authorId:row.author_id,restricted:row.restricted,
    targetAuthorIds:row.target_authors}) : actor.role==='admin'
}

export async function readSources(db,teamId,ids=null) {
  return (await db.query(sourceQuery,[teamId,ids])).rows
}

export async function sourcesByKey(db,teamId,refs) {
  const ids=[...new Set(refs.map(ref=>ref.id))]
  const rows=ids.length?await readSources(db,teamId,ids):[]
  return new Map(rows.map(row=>[sourceKey(row),row]))
}

// An evaluation edit stores the outgoing snapshot. A text version is the first
// evaluation version after the previous text edit, regardless of later score edits.
async function evaluationHistory(db,teamId,ids) {
  if (!ids.length) return []
  return (await db.query(
    "WITH history AS (SELECT h.*,coalesce(lag(h.version) OVER (PARTITION BY h.evaluation_id ORDER BY h.version)+1,1) AS text_version "+
    "FROM desk_evaluation_history h WHERE h.team_id=$1 AND h.evaluation_id=ANY($2::text[]) AND 'text'=ANY(h.changed)) "+
    "SELECT 'evaluation' AS kind,h.team_id,e.id,e.author_id,h.snapshot->>'body' AS body, "+
    "coalesce((h.snapshot->>'restricted')::boolean,false) AS restricted,h.snapshot->>'textUpdatedAt' AS written_at, "+
    "h.text_version AS version,'artifact' AS parent_kind,r.id AS parent_id,r.title AS parent_title,r.version AS parent_version, "+
    "coalesce(nullif(u.display_name,''),e.author_id) AS author, "+
    "ARRAY(SELECT DISTINCT m.author_id FROM desk_records m WHERE m.team_id=e.team_id AND m.kind='material' "+
    "AND m.id IN (SELECT jsonb_array_elements_text(coalesce(h.snapshot->'targetMaterialIds','[]'::jsonb)))) AS target_authors "+
    "FROM history h JOIN desk_evaluations e ON e.team_id=h.team_id AND e.id=h.evaluation_id "+
    "JOIN desk_records r ON r.team_id=e.team_id AND r.id=e.artifact_id AND r.kind='artifact' "+
    "LEFT JOIN team_members u ON u.team_id=e.team_id AND u.user_id=e.author_id",[teamId,ids])).rows
}

export async function reviewReferences(db,teamId,refs) {
  const oldPointIds=[...new Set(refs.filter(ref=>ref.pointId&&ref.version==null).map(ref=>ref.pointId))]
  const oldPoints=oldPointIds.length?(await db.query(
    'SELECT * FROM desk_review_points WHERE team_id=$1 AND id=ANY($2::text[])',[teamId,oldPointIds])).rows:[]
  const byPoint=new Map(oldPoints.map(point=>[point.id,pointReference(point)]))
  const fixed=refs.map(ref=>{
    const point=byPoint.get(ref.pointId)
    return point&&sourceKey(point)===sourceKey(ref)&&point.quote===ref.quote?point:ref
  })
  const current=await sourcesByKey(db,teamId,fixed)
  const historical=await evaluationHistory(db,teamId,[...new Set(fixed.filter(ref=>ref.kind==='evaluation'&&
    ref.version!=null&&current.get(sourceKey(ref))?.version!==ref.version).map(ref=>ref.id))])
  const byVersion=new Map(historical.map(row=>[sourceKey(row)+':'+row.version,row]))
  return new Map(fixed.map((ref,index)=>{
    const latest=current.get(sourceKey(ref))
    const old=byVersion.get(sourceKey(ref)+':'+ref.version)
    const stillPresent=ref.quote ? latest?.body.includes(ref.quote) :
      latest && (ref.version==null || latest.version===ref.version || latest.body===old?.body)
    const row=stillPresent ? latest : old && (!ref.quote || old.body.includes(ref.quote)) ? old : undefined
    return [referenceKey(refs[index]),row]
  }))
}

export async function pendingReviewText(db,actor) {
  const rows=await readSources(db,actor.teamId)
  const {rows:processed}=await db.query(
    'SELECT source_kind,source_id,source_version FROM desk_text_processing WHERE team_id=$1',[actor.teamId])
  const seen=new Set(processed.map(row=>sourceKey({kind:row.source_kind,id:row.source_id})+':'+row.source_version))
  return rows.filter(row=>sourceVisible(actor,row) && !seen.has(sourceKey(row)+':'+row.version))
}

export function registerReviewSources(app,pool) {
  app.get(endpoint+'/:kind/:id',req=>transaction(pool,req,false,async(tx,actor)=>{
    if (!sourceKinds.has(req.params.kind)) throw failure(404,'找不到这条文字来源')
    let row
    if (req.query?.pointId) {
      const {rows:[point]}=await tx.query(
        'SELECT * FROM desk_review_points WHERE team_id=$1 AND id=$2 AND source_kind=$3 AND source_id=$4',
        [actor.teamId,req.query.pointId,req.params.kind,req.params.id])
      if (!point) throw failure(404,'找不到这条文字来源')
      const ref=pointReference(point)
      row=(await reviewReferences(tx,actor.teamId,[ref])).get(referenceKey(ref))
    } else row=(await readSources(tx,actor.teamId,[req.params.id])).find(row=>row.kind===req.params.kind)
    if (!row || !sourceVisible(actor,row)) throw failure(404,'找不到这条文字来源')
    return viewSource(row)
  }))
}
