import { failure } from './auth.ts'
import { transaction } from './core.ts'
import { pointReference, referenceKey, reviewReferences, sourceVisible } from './review-sources.ts'

const statusOptions=new Set(['open','adopted','rejected','verified'])
const root='/v1/teams/:teamId'
export const pointSource=pointReference

export function pointSources(db,teamId,points) {
  return reviewReferences(db,teamId,points.map(pointReference))
}

export async function reviewPoints(db,teamId,{reviewId=null,issues=null,author=null}={}) {
  const {rows}=await db.query(`SELECT p.* FROM desk_review_points p WHERE team_id=$1
    AND ($2::text IS NULL OR review_id=$2) AND ($3::text[] IS NULL OR issue_id=ANY($3))
    AND ($4::text IS NULL OR author_id=$4) ORDER BY id`,[teamId,reviewId,issues,author])
  return rows
}

function issueAudience(actor,row,points,sources) {
  if (row.target_kind==='personal-direction' && row.to_user!==actor.id) return false
  if (!points.length && row.restricted && actor.role!=='admin' && row.to_user!==actor.id) return false
  return points.every(point=>sourceVisible(actor,sources.get(referenceKey(pointSource(point)))))
}

export async function issuesFor(db,actor,{reviewId=null,id=null,mine=false,status=null,publicOnly=false}={}) {
  const {rows}=await db.query(`SELECT * FROM desk_issues WHERE team_id=$1
    AND ($2::text IS NULL OR review_id=$2) AND ($3::text IS NULL OR id=$3)
    AND ($4::text IS NULL OR to_user=$4) AND ($5::text IS NULL OR status=$5)
    ORDER BY urgent DESC,specific DESC,people DESC,created_at,id`,
  [actor.teamId,reviewId,id,mine?actor.id:null,status])
  if (!rows.length) return []
  const points=await reviewPoints(db,actor.teamId,{issues:rows.map(row=>row.id)})
  const sources=await pointSources(db,actor.teamId,points)
  const grouped=new Map()
  for (const point of points) {
    if (!grouped.has(point.issue_id)) grouped.set(point.issue_id,[])
    grouped.get(point.issue_id).push(point)
  }
  const visible=[]
  for (const row of rows) {
    const linked=grouped.get(row.id)??[]
    const restricted=row.target_kind==='personal-direction' || (linked.length?
      linked.some(point=>sources.get(referenceKey(pointSource(point)))?.restricted!==false):row.restricted)
    if ((publicOnly&&restricted)||!issueAudience(actor,row,linked,sources)) continue
    visible.push({id:row.id,reviewId:row.review_id,title:row.title,action:row.action,to:row.to_user,
      target:{kind:row.target_kind,id:row.target_id},people:row.people,restricted,specific:row.specific,
      urgent:row.urgent,status:row.status,reason:row.reason,version:row.version,createdAt:row.created_at,
      adoptedAt:row.adopted_at,verifiedAt:row.verified_at,canDecide:row.to_user===actor.id||actor.role==='admin',
      quotes:linked.map(point=>({id:point.id,text:point.quote,source:pointSource(point)}))})
  }
  return visible
}

export async function feedbackResults(db,actor) {
  const points=await reviewPoints(db,actor.teamId,{author:actor.id})
  const issues=await issuesFor(db,actor,{})
  const byId=new Map(issues.map(issue=>[issue.id,issue]))
  const sources=await pointSources(db,actor.teamId,points)
  return points.filter(point=>sourceVisible(actor,sources.get(referenceKey(pointSource(point))))).map(point=>{
    const issue=byId.get(point.issue_id)
    return {id:point.id,text:point.quote,source:pointSource(point),type:point.point_type,
      target:{kind:point.target_kind,id:point.target_id},
      issue:issue?{id:issue.id,status:issue.status,reason:issue.reason,title:issue.title}:null}
  })
}

export function registerReviewIssues(app,pool) {
  app.get(root+'/issues',req=>transaction(pool,req,false,async(tx,actor)=>{
    const status=req.query?.status||null
    if (status&&!statusOptions.has(status)) throw failure(422,'议题状态无效')
    return {items:await issuesFor(tx,actor,{status,mine:actor.role!=='admin'||req.query?.mine==='1'})}
  }))
  app.post(root+'/issues/:id/decide',req=>transaction(pool,req,true,async(tx,actor)=>{
    const args=[actor.teamId,req.params.id]
    const {rows:[row]}=await tx.query('SELECT * FROM desk_issues WHERE team_id=$1 AND id=$2 FOR UPDATE',args)
    const [issue]=row?await issuesFor(tx,actor,{id:row.id}):[]
    if (!issue) throw failure(404,'议题不可见')
    if (!issue.canDecide) throw failure(403,'只有收件人或管理员能处理议题')
    if (req.body?.version!==row.version) throw failure(409,'议题已更新，请刷新')
    const {status,reason=''}=req.body
    if (!['adopted','rejected','verified'].includes(status)||typeof reason!=='string'||reason.length>2000||
        (status==='rejected'&&!reason.trim())) throw failure(422,'请填写有效的处理结果和驳回理由')
    if (status==='verified' ? row.status!=='adopted' : row.status!=='open')
      throw failure(409,'议题当前状态不能使用此操作')
    await tx.query(`UPDATE desk_issues SET status=$3,reason=$4,decided_by=$5,decided_at=now(),version=version+1,
      adopted_at=CASE WHEN $3='adopted' THEN now() ELSE adopted_at END,
      verified_at=CASE WHEN $3='verified' THEN now() ELSE verified_at END
      WHERE team_id=$1 AND id=$2`,[...args,status,reason.trim(),actor.id])
    return (await issuesFor(tx,actor,{id:row.id}))[0]
  }))
  app.get(root+'/my-feedback-results',req=>transaction(pool,req,false,async(tx,actor)=>({items:await feedbackResults(tx,actor)})))
}
