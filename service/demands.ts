import { randomUUID } from 'node:crypto'
import { failure } from './auth.ts'
import { toRecord, transaction } from './core.ts'
import { addDirection } from './hot-directions.ts'
import { materialViews } from './material-card.ts'

const root='/v1/teams/:teamId/demands'
const states=new Set(['open','direction','met'])

function memberText(value, name, max, required=true) {
  if (typeof value!=='string') throw failure(422,'请填写'+name)
  const text=value.trim()
  if ((required&&!text)||[...text].length>max) throw failure(422,name+'最多 '+max+' 字')
  return text
}

export function demandFields(value) {
  const body=memberText(value,'需求',500)
  const key=body.normalize('NFKC').toLowerCase().replace(/[\p{P}\p{White_Space}]/gu,'')
  if (!key) throw failure(422,'请填写具体需求')
  return {key,body}
}

export async function upsertMissingDemand(tx, teamId, value) {
  const {body,key}=demandFields(value)
  const {rows:[row]}=await tx.query(
    "INSERT INTO desk_demands(team_id,id,author_id,body,norm_key,origin,review_mentions) "+
    "VALUES($1,$2,'',$3,$4,'review',1) ON CONFLICT(team_id,norm_key) WHERE status='open' "+
    "DO UPDATE SET review_mentions=desk_demands.review_mentions+1 RETURNING id",
    [teamId,randomUUID(),body,key])
  return row.id
}

async function demandRows(tx,actor,{status=null,id=null}={}) {
  const {rows}=await tx.query(`SELECT d.id,d.author_id AS "authorId",d.body,d.status,d.origin,d.version,
      d.review_mentions AS "reviewMentions",d.created_at AS "createdAt",d.met_at AS "metAt",
      h.id AS "directionId",h.label AS "directionTitle",m.id AS "materialId",m.title AS "materialTitle",
      coalesce(nullif(a.display_name,''),d.author_id) AS "authorName"
    FROM desk_demands d
    LEFT JOIN team_members a ON a.team_id=d.team_id AND a.user_id=d.author_id
    LEFT JOIN desk_hot_directions h ON h.team_id=d.team_id AND h.owner_id='' AND h.id=d.direction_id
    LEFT JOIN desk_records m ON m.team_id=d.team_id AND m.kind='material' AND m.id=d.material_id
    WHERE d.team_id=$1 AND ($2::text IS NULL OR d.status=$2) AND ($3::text IS NULL OR d.id=$3)
    ORDER BY d.created_at DESC,d.id`,[actor.teamId,status,id])
  if (!rows.length) return []
  const votes=(await tx.query(`SELECT v.demand_id AS "demandId",v.user_id AS "userId",v.note,
      coalesce(nullif(m.display_name,''),v.user_id) AS name
    FROM desk_demand_votes v LEFT JOIN team_members m ON m.team_id=v.team_id AND m.user_id=v.user_id
    WHERE v.team_id=$1 AND v.demand_id=ANY($2::text[]) ORDER BY v.created_at,v.user_id`,
    [actor.teamId,rows.map(row=>row.id)])).rows
  const byDemand=new Map()
  for (const {demandId,...vote} of votes) {
    if (!byDemand.has(demandId)) byDemand.set(demandId,[])
    byDemand.get(demandId).push(vote)
  }
  return rows.map(({directionId,directionTitle,materialId,materialTitle,...row})=>{
    const votes=byDemand.get(row.id)??[]
    return {...row,votes,voteCount:votes.length,ownVote:votes.some(item=>item.userId===actor.id),
      direction:directionId?{id:directionId,title:directionTitle}:null,
      material:materialId?{id:materialId,title:materialTitle}:null}
  })
}

async function lockDemand(tx,actor,id) {
  const {rows:[row]}=await tx.query('SELECT * FROM desk_demands WHERE team_id=$1 AND id=$2 FOR UPDATE',[actor.teamId,id])
  if (!row) throw failure(404,'需求不存在')
  return row
}

async function recordVote(tx,actor,id,note) {
  await tx.query("INSERT INTO desk_demand_votes(team_id,demand_id,user_id,note) VALUES($1,$2,$3,$4) "+
    "ON CONFLICT (team_id,demand_id,user_id) DO UPDATE SET note=CASE WHEN excluded.note='' "+
    "THEN desk_demand_votes.note ELSE excluded.note END",[actor.teamId,id,actor.id,note])
}

async function oneDemand(tx,actor,id) { return (await demandRows(tx,actor,{id}))[0] }

function requireVersion(row,version) {
  if (version!==row.version) throw failure(409,'需求有新版本，请刷新后重试')
}

export function registerDemands(app,pool) {
  app.get(root,req=>transaction(pool,req,false,async(tx,actor)=>{
    const status=req.query?.status||null
    if (status && !states.has(status)) throw failure(422,'请选择有效的需求状态')
    return {items:await demandRows(tx,actor,{status})}
  }))
  app.post(root,req=>transaction(pool,req,true,async(tx,actor)=>{
    const {body,key}=demandFields(req.body?.body), id=randomUUID()
    const {rows:[row]}=await tx.query(
      "INSERT INTO desk_demands(team_id,id,author_id,body,norm_key) VALUES($1,$2,$3,$4,$5) "+
      "ON CONFLICT(team_id,norm_key) WHERE status='open' DO UPDATE SET norm_key=desk_demands.norm_key RETURNING id",
      [actor.teamId,id,actor.id,body,key])
    if (row.id!==id) await recordVote(tx,actor,row.id,'')
    return oneDemand(tx,actor,row.id)
  }))
  app.post(root+'/:id/vote',req=>transaction(pool,req,true,async(tx,actor)=>{
    const row=await lockDemand(tx,actor,req.params.id)
    await recordVote(tx,actor,row.id,memberText(req.body?.note??'','补充说明',500,false))
    return oneDemand(tx,actor,row.id)
  }))
  app.delete(root+'/:id/vote',req=>transaction(pool,req,true,async(tx,actor)=>{
    const row=await lockDemand(tx,actor,req.params.id)
    await tx.query('DELETE FROM desk_demand_votes WHERE team_id=$1 AND demand_id=$2 AND user_id=$3',
      [actor.teamId,row.id,actor.id])
    return oneDemand(tx,actor,row.id)
  }))
  app.post(root+'/:id/to-direction',req=>transaction(pool,req,true,async(tx,actor)=>{
    if (actor.role!=='admin') throw failure(403,'只有管理员可以把需求转为团队方向')
    await tx.query('SELECT id FROM teams WHERE id=$1 FOR UPDATE',[actor.teamId])
    const row=await lockDemand(tx,actor,req.params.id)
    requireVersion(row,req.body?.version)
    if (row.status!=='open') throw failure(409,'只有开放中的需求可以转成方向')
    const {row:direction}=await addDirection(tx,actor.teamId,'',req.body.label??row.body)
    await tx.query("UPDATE desk_demands SET status='direction',direction_id=$3,version=version+1 WHERE team_id=$1 AND id=$2",
      [actor.teamId,row.id,direction.id])
    return oneDemand(tx,actor,row.id)
  }))
  app.post(root+'/:id/met',req=>transaction(pool,req,true,async(tx,actor)=>{
    const row=await lockDemand(tx,actor,req.params.id)
    if (actor.role!=='admin' && actor.id!==row.author_id) throw failure(403,'只有提出人或管理员可以确认满足')
    requireVersion(row,req.body?.version)
    if (row.status==='met') throw failure(409,'需求已经标为已满足')
    if (typeof req.body.materialId!=='string' || !req.body.materialId) throw failure(422,'请选择已发布的素材')
    const {rows:[material]}=await tx.query("SELECT * FROM desk_records WHERE team_id=$1 AND id=$2 AND kind='material' "+
      "AND archived_at IS NULL FOR SHARE",[actor.teamId,req.body.materialId])
    if (!material) throw failure(422,'请选择已发布的素材')
    const [view]=await materialViews(tx,actor,[toRecord(material)])
    if (view.state!=='published'||view.archivedAt) throw failure(422,'请选择已发布的素材')
    await tx.query("UPDATE desk_demands SET status='met',material_id=$3,version=version+1,met_at=now() WHERE team_id=$1 AND id=$2",
      [actor.teamId,row.id,material.id])
    return oneDemand(tx,actor,row.id)
  }))
}
