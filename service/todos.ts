import { databaseLimitBytes, retention } from '../src/capability-rules.js'
import { failure } from './auth.ts'
import { transaction } from './core.ts'
import { databaseSizeBytes } from './dashboard.ts'
import { oldMaterialFeedback } from './evaluations.ts'
import { postIsStale } from './metrics.ts'
import { postReadingSeries, publishedPosts } from './post-views.ts'
import { postsContext } from './posts.ts'
import { issuesFor } from './review-issues.ts'
import { proposalsFor } from './review-proposals.ts'
import { dueReviews } from './reviews.ts'
import { teamClock } from './team-time.ts'

const root='/v1/teams/:teamId/todos'
const todo=(kind,key,title,target)=>({kind,key:kind+':'+key,title,target})
const periodLabel={week:'周',month:'月',year:'年'}

async function preferences(tx,actor) {
  return (await tx.query('SELECT data FROM desk_preferences WHERE team_id=$1 AND user_id=$2',
    [actor.teamId,actor.id])).rows[0]?.data??{}
}

async function memberTodos(db,actor,clockOf,sizeOf,data) {
  const {teamId,id}=actor,items=[]
  const clock=await clockOf(db,teamId)
  const {rows:flags}=await db.query(`SELECT f.id,f.flag,r.id AS material,r.title
    FROM desk_material_flags f JOIN desk_records r ON r.team_id=f.team_id AND r.id=f.material_id
    WHERE f.team_id=$1 AND r.author_id=$2 AND f.cleared_at IS NULL AND r.archived_at IS NULL
    ORDER BY f.raised_at,f.id`,[teamId,id])
  for (const flag of flags) items.push(todo('material-'+flag.flag,flag.id,
    flag.title+(flag.flag==='stale'?'待更新':'疑似失效'),{type:'material',id:flag.material}))
  const handled=new Set(Array.isArray(data.handledOldFeedback)?data.handledOldFeedback:[])
  for (const row of await oldMaterialFeedback(db,actor)) {
    const time=new Date(row.updatedAt).toISOString()
    const item=todo('material-old-feedback',[row.materialId,row.materialVersion,time].join(':'),
      row.title+'的旧版本收到问题反馈',{type:'material',id:row.materialId,version:row.materialVersion})
    if (!handled.has(item.key)) items.push(item)
  }
  const issues=await issuesFor(db,actor,{mine:true,status:'open'})
  for (const issue of issues) items.push(todo('issue',issue.id,issue.title,{type:'issue',id:issue.id,reviewId:issue.reviewId}))
  for (const period of await dueReviews(db,teamId,clock)) items.push(todo('review-due',
    period.level+':'+period.periodKey,'待生成'+periodLabel[period.level]+'复盘 · '+period.periodKey,{type:'review-due',...period}))

  const {platforms}=await postsContext(db,teamId)
  const posts=(await publishedPosts(db,actor,clock,platforms,{owner:id})).filter(post=>post.own&&post.kind==='post')
  const readings=await postReadingSeries(db,teamId,posts,clock.zone)
  for (const post of posts) {
    const latest=readings.get(post.id).history[0]
    if (postIsStale(post,latest?.observedAt,clock))
      items.push(todo('post-stale',post.id+':'+(latest?.id??'no-read'),post.title+'建议更新数据',{type:'post',id:post.id}))
  }
  if (actor.role==='admin') {
    for (const proposal of await proposalsFor(db,actor,{})) {
      if (['pending','candidate-ready'].includes(proposal.status)) items.push(todo('proposal',
        proposal.id+':'+proposal.status,proposal.status==='pending'?'有提案待审批':'有任务卡候选版本待激活',
        {type:'proposal',id:proposal.id,reviewId:proposal.reviewId,cardId:proposal.target?.cardId}))
    }
    if (await sizeOf(db,teamId)>=databaseLimitBytes()*retention.capacityWarnRatio)
      items.push(todo('capacity','database','数据库已达到容量复核线',{type:'settings'}))
    const {rows}=await db.query("SELECT id,body FROM desk_demands WHERE team_id=$1 AND origin='review' AND status='open' "+
      "ORDER BY created_at,id",[teamId])
    for (const row of rows) items.push(todo('missing-demand',row.id,row.body,{type:'demand',id:row.id}))
  }
  return items
}

async function persist(tx,actor,settings) {
  await tx.query(`INSERT INTO desk_preferences(team_id,user_id,data) VALUES($1,$2,$3::jsonb)
    ON CONFLICT(team_id,user_id) DO UPDATE SET data=desk_preferences.data||excluded.data`,
  [actor.teamId,actor.id,JSON.stringify(settings)])
}

export function registerTodos(app,pool,{clockOf=teamClock,sizeOf=databaseSizeBytes}={}) {
  async function read(tx,actor) {
    const data=await preferences(tx,actor)
    const items=await memberTodos(tx,actor,clockOf,sizeOf,data)
    const seen=new Set(Array.isArray(data.seenTodos)?data.seenTodos:[])
    return {data,items,seen}
  }
  app.get(root,req=>transaction(pool,req,false,async(tx,actor)=>{
    const {items,seen}=await read(tx,actor)
    return {items:items.map(item=>({...item,seen:seen.has(item.key)})),
      unseen:items.filter(item=>!seen.has(item.key)).length}
  }))
  app.post(root+'/seen',req=>transaction(pool,req,true,async(tx,actor)=>{
    const keys=req.body?.keys
    if (!Array.isArray(keys)||keys.length>1000||keys.some(key=>typeof key!=='string'||!key.length||key.length>500))
      throw failure(422,'待办编号无效')
    const {items,seen}=await read(tx,actor)
    for (const key of keys) seen.add(key)
    const seenTodos=items.map(item=>item.key).filter(key=>seen.has(key))
    await persist(tx,actor,{seenTodos})
    return {keys:seenTodos}
  }))
  app.post(root+'/complete',req=>transaction(pool,req,true,async(tx,actor)=>{
    const key=req.body?.key
    if (typeof key!=='string'||!key.startsWith('material-old-feedback:')) throw failure(422,'请选择要处理的旧版本反馈')
    const {data,items}=await read(tx,actor)
    if (!items.some(item=>item.kind==='material-old-feedback'&&item.key===key)) throw failure(404,'待办不存在')
    const handled=new Set(Array.isArray(data.handledOldFeedback)?data.handledOldFeedback:[])
    handled.add(key)
    await persist(tx,actor,{handledOldFeedback:[...handled]})
    return {key}
  }))
}
