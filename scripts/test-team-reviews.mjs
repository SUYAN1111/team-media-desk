import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startDemo } from '../service/demo.ts'
import { teamClock } from '../service/team-time.ts'
import { fakeMakingNode, makingApi, waitFor } from './team-making-fixture.mjs'
import { evaluationPath, materialRef, privateQuote, problems, publishReviewMaterial, requests, reviewReply, score } from './team-review-fixture.mjs'

const directory=await mkdtemp(join(tmpdir(),'desk-reviews-'))
const roster=['意见作者','素材作者甲','素材作者乙','日复盘成员','管理员','管理员乙']
const nodes=[]
let demo
let now=new Date()
const capacityMB=value=>Math.round(value*1024*1024)
let capacity=capacityMB(7167.9)
let periodResponse
let rejectDay=false
let leaseGate
const calls=new Map()
try {
  demo=await startDemo(directory,0,{members:roster,pollHotspots:false,todoCapacity:()=>capacity,
    reviewClock:(db,team)=>teamClock(db,team,now)})
  const {pool}=demo
  const [writer,owner,other,runner,admin,secondAdmin]=roster.map(id=>makingApi(demo,id))
  await pool.query("UPDATE team_members SET role='admin' WHERE team_id='demo' AND user_id=$1",[roster[5]])
  const act=async (actor,path,body={},status='done',key)=>{
    const operation=await actor.run(path,body,key)
    assert.equal(operation.status,status,operation.problem)
    return operation.result
  }
  const a=await publishReviewMaterial(owner,'日复盘用图和示例')
  const b=await publishReviewMaterial(other,'旧版本说明')
  const work=await writer.create('copy',{title:'意见对应的制作',materials:[materialRef(a),materialRef(b)]})
  const day=()=>{now=new Date(Math.max(Date.now()+1000,now.getTime()+1000))}
  const d1=(await runner.call('GET','/reviews')).today
  const select=async id=>(await pool.query("SELECT id,status,attempt,holder,watermark_from::text AS since,"+
    "watermark_to::text AS until,stats,model_started,quota_refunded,quota_day,run_ids FROM desk_reviews WHERE team_id='demo' AND id=$1",[id])).rows[0]
  const usage=async (kind='daily-review')=>(await pool.query("SELECT period,count FROM desk_usage WHERE team_id='demo' AND kind=$1"+
    ' ORDER BY period',[kind])).rows
  const todoItems=async member=>(await member.call('GET','/todos')).items

  await runner.call('POST','/artifacts/'+work.id+'/like',{})
  day()
  const empty=await act(runner,'/reviews/day')
  assert.equal(empty.status,'empty')
  const emptyRow=await select(empty.id)
  assert.equal(emptyRow.since,'-infinity')
  assert.equal(emptyRow.stats.likes,1)
  assert.deepEqual(emptyRow.run_ids,[])
  assert.deepEqual(await usage(),[])
  assert.equal((await runner.call('GET','/reviews/'+empty.id)).summary,'今天没有新评价')
  const unreachable=await runner.run('/reviews/day',{})
  assert.equal(unreachable.status,'done','没有新数据时连离线节点也无需连接')
  assert.equal(unreachable.result.status,'empty')
  const emptyNext=await select(unreachable.result.id)
  assert.equal(emptyNext.since,emptyRow.until)
  assert.equal(emptyNext.stats.likes,0)

  const evaluation={
    items:[score(a,'up'),score(b,'mid')],recommendation:'fit',body:privateQuote,restricted:true,targetMaterialIds:[a.id]
  }
  const original=await writer.call('PUT',evaluationPath(work),evaluation)
  await pool.query("UPDATE desk_evaluations SET scores_updated_at=now()+interval '3 seconds' WHERE id=$1",[original.id])
  await pool.query("UPDATE desk_evaluation_items SET updated_at=now()+interval '3 seconds' WHERE evaluation_id=$1",[original.id])
  now=new Date(Date.now()+5000)
  await act(runner,'/reviews/day',{},'failed')
  const {rows:[failure]}=await pool.query("SELECT id FROM desk_reviews WHERE status='failed'")
  const failed=await select(failure.id)
  assert.equal(failed.since,emptyNext.until)
  assert.equal(failed.model_started,false)
  assert.equal(failed.quota_refunded,true)
  assert.equal((await usage())[0]?.count ?? 0,0)

  async function setupNode(account,id) {
    const seen=[]
    calls.set(id,seen)
    nodes.push(await fakeMakingNode(demo,id,{calls:seen,respond(task,input){
      if (leaseGate && id===roster[3] && input.system.includes('issues:[{title,pointIds')) {
        return leaseGate.then(()=>reviewReply(task,input))
      }
      if (rejectDay && input.system.includes('issues:[{title,pointIds')) return {summary:'不可用',digest:'',issues:[]}
      if (periodResponse && input.system.includes('personalIssues:')) return periodResponse(input)
      return reviewReply(task,input)
    }}))
    return account
  }
  await setupNode(runner,roster[3])
  await setupNode(admin,roster[4])
  const first=await act(runner,'/reviews/day',{},'done','retry-unattempted')
  const retried=await select(first.id)
  assert.equal((await usage())[0].count,1,'IR-02：退款后用模型成功的复盘应当计次')
  assert.equal(first.id,failed.id)
  assert.equal(retried.attempt,2)
  assert.equal(retried.since,failed.since)
  assert.equal(retried.until,failed.until)
  assert.notEqual(retried.holder,failed.holder)
  assert.equal(retried.stats.ratings.total,2)
  assert.deepEqual(retried.stats.byMaterial.map(r=>[r.materialId,r.insufficient,r.total]).sort(),
    [[a.id,true,1],[b.id,true,1]].sort())
  assert.deepEqual(retried.stats.ratings,{total:2,up:1,mid:1,down:0,reasons:{}})
  assert.equal(calls.get(roster[3]).length,1)
  assert.equal((await pool.query('SELECT 1 FROM desk_text_processing WHERE source_id=$1',[original.id])).rowCount,0)

  for (const body of [problems.join(''),...requests])
    await writer.call('POST','/materials/'+a.id+'/feedback',{version:a.version,body,restricted:false})
  day()
  const daily=await act(admin,'/reviews/day')
  const report=await admin.call('GET','/reviews/'+daily.id)
  assert.notEqual(report.id,first.id)
  assert.ok(report.issues.some(issue=>issue.restricted&&issue.quotes.some(quote=>quote.text===privateQuote)))
  assert.equal(report.issues.filter(issue=>issue.quotes.some(quote=>problems.includes(quote.text))).length,2)
  assert.equal(report.issues.flatMap(issue=>issue.quotes).filter(quote=>quote.text==='模型捏造的引文').length,0)
  const demand=(await admin.call('GET','/demands?status=open')).items[0]
  assert.deepEqual([demand.reviewMentions,demand.voteCount],[2,0])
  assert.equal((await pool.query('SELECT 1 FROM desk_text_processing WHERE source_id=$1',[original.id])).rowCount,1)
  assert.equal((await pool.query('SELECT 1 FROM desk_material_flags')).rowCount,0)
  assert.equal((await usage())[0].count,2)
  const protectedPath='/review-sources/evaluation/'+original.id
  assert.equal((await owner.call('GET',protectedPath)).body,privateQuote)
  await other.call('GET',protectedPath,undefined,404)
  assert.ok(!(await other.call('GET','/reviews/'+daily.id)).issues.some(issue=>issue.restricted))
  for (const actor of [writer,owner,other,runner,admin]) {
    for (const path of ['/reviews','/reviews/stats','/reviews/'+daily.id,'/issues','/my-feedback-results','/todos']) {
      const response=await actor.call('GET',path)
      assertRatingAnonymous(response)
      if (path==='/reviews/'+daily.id) assert.ok(!JSON.stringify([response.summary,response.digest]).includes(privateQuote))
    }
  }
  for (const [user,entries] of calls) {
    for (const {input} of entries) {
      assertRatingAnonymous(input)
      const wire=JSON.stringify(input)
      if (user!==roster[4]||input.system.includes('issues:[{title,pointIds')) assert.ok(!wire.includes(privateQuote))
      for (const name of roster) assert.ok(!JSON.stringify(input).includes(name),'节点收到姓名 '+name)
    }
  }
  const found=report.issues.find(issue=>issue.quotes.some(quote=>quote.text===problems[0]))
  assert.equal(found.people,1)
  await other.call('POST','/issues/'+found.id+'/decide',{version:found.version,status:'adopted'},403)
  await owner.call('POST','/issues/'+found.id+'/decide',{version:found.version,status:'rejected'},422)
  const adopted=await owner.call('POST','/issues/'+found.id+'/decide',{version:found.version,status:'adopted'})
  assert.equal(adopted.status,'adopted')
  assert.ok((await writer.call('GET','/my-feedback-results')).items.some(item=>item.issue?.id===found.id&&item.issue.status==='adopted'))
  const verified=await owner.call('POST','/issues/'+found.id+'/decide',{version:adopted.version,status:'verified'})
  assert.equal(verified.adoptedAt,adopted.adoptedAt)
  assert.ok(verified.verifiedAt)
  const added=await writer.call('POST','/demands',{body:'需要视频封面规范'})
  await writer.call('POST','/demands/'+added.id+'/met',{version:added.version,materialId:a.id})
  const metrics=await writer.call('GET','/metrics?person=me&ids=demandsRaised,demandsMet,adoptedSuggestions')
  assert.deepEqual(metrics.items.map(row=>row.value),[1,1,1])

  const changed=await writer.call('PUT',evaluationPath(work),{...evaluation,version:original.version,items:[score(a,'down',['用不了']),score(b,'mid')]})
  await pool.query("UPDATE desk_evaluations SET scores_updated_at=$1 WHERE id=$2",[new Date(now.getTime()+1000),original.id])
  await pool.query("UPDATE desk_evaluation_items SET updated_at=$1 WHERE evaluation_id=$2 AND material_id=$3",
    [new Date(now.getTime()+1000),original.id,a.id])
  await pool.query("UPDATE desk_evaluation_history SET replaced_at=$1 WHERE evaluation_id=$2",[new Date(now.getTime()+1000),original.id])
  day()
  day()
  const changedReview=await act(admin,'/reviews/day')
  const checkedChange=await select(changedReview.id)
  assert.equal(checkedChange.stats.changedRatings,1)
  assert.equal(checkedChange.stats.ratings.total,1)
  assert.equal(checkedChange.stats.ratings.down,1)
  assert.deepEqual(checkedChange.stats.byMaterial.map(row=>row.total),[1])
  const released=await writer.call('PUT',evaluationPath(work),{...evaluation,version:changed.version,restricted:false,targetMaterialIds:[],
    items:[score(a,'down',['用不了']),score(b,'mid')]})
  assert.equal((await other.call('GET',protectedPath)).body,privateQuote)
  assert.ok((await other.call('GET','/reviews/'+daily.id)).issues.some(issue=>issue.quotes.some(quote=>quote.text===privateQuote)))
  assert.equal(released.version,changed.version+1)

  await runner.call('GET','/reviews/stats?from=2026-02-30',undefined,422)
  assert.equal((await todoItems(admin)).some(item=>item.kind==='capacity'),false)
  capacity=capacityMB(7168)
  assert.equal((await todoItems(admin)).some(item=>item.kind==='capacity'),true)
  capacity=capacityMB(7200)
  assert.equal((await todoItems(admin)).some(item=>item.kind==='capacity'),true)
  assert.equal((await todoItems(runner)).some(item=>item.kind==='capacity'),false)
  const due=(await todoItems(runner)).filter(item=>item.kind==='review-due')
  assert.equal(due.length,3)
  await Promise.all(due.slice(0,2).map(({key})=>runner.call('POST','/todos/seen',{keys:[key]})))
  assert.deepEqual((await todoItems(runner)).filter(item=>item.seen).map(item=>item.key).sort(),due.slice(0,2).map(item=>item.key).sort())
  assert.ok((await todoItems(admin)).some(item=>item.kind==='missing-demand'))
  assert.ok((await todoItems(owner)).some(item=>item.kind==='issue'&&item.target.reviewId===report.id))

  await writer.call('POST','/materials/'+a.id+'/feedback',{version:a.version,body:'达到当天额度前仍需复核。'})
  day()
  await admin.call('POST','/reviews/day',{},429,'fourth-same-day')
  const tomorrow=new Date(d1+'T08:00:00+08:00')
  tomorrow.setUTCDate(tomorrow.getUTCDate()+1)
  now=tomorrow
  rejectDay=true
  const bad=await admin.run('/reviews/day',{})
  assert.equal(bad.status,'failed')
  const {rows:[spent]}=await pool.query("SELECT id FROM desk_reviews WHERE status='failed' ORDER BY created_at DESC LIMIT 1")
  const spentRow=await select(spent.id)
  assert.equal(spentRow.model_started,true)
  assert.equal(spentRow.quota_refunded,false)
  assert.deepEqual((await usage()).map(row=>row.count),[3,1])
  rejectDay=false
  const fourth=await act(admin,'/reviews/day')
  assert.equal(fourth.id,spent.id)
  assert.equal((await select(fourth.id)).until,spentRow.until)
  await writer.call('POST','/materials/'+a.id+'/feedback',{version:a.version,body:'需要继续核对细节。'})
  day()
  assert.deepEqual((await usage()).map(row=>row.count),[3,1])
  console.log('日复盘：仅点赞推进水位、发起前失败退额、原区间重试、汇总评分、F7a 动态原话、议题分开、需求合并、议题处理与额度通过')

  let release
  now=new Date(d1+'T23:59:59+08:00')
  now.setUTCDate(now.getUTCDate()+1)
  leaseGate=new Promise(resolve=>{release=resolve})
  const accept=await runner.call('POST','/reviews/day',{},202,'cross-midnight')
  await waitFor(()=>calls.get(roster[3]).some(({input})=>JSON.stringify(input).includes('需要继续核对细节。')&&
    input.system.includes('issues:[{title,pointIds')),'第一次跨午夜复盘进入 T11')
  const {rows:[running]}=await pool.query("SELECT id,holder FROM desk_reviews WHERE status='running' AND level='day'")
  now=new Date(now.getTime()+3000)
  await admin.call('POST','/reviews/day',{},409,'across-midnight-blocked')
  await pool.query("UPDATE desk_reviews SET lease_until=now()-interval '1 second' WHERE id=$1",[running.id])
  const takeover=await act(admin,'/reviews/day')
  release()
  leaseGate=null
  assert.equal(takeover.id,running.id)
  const winning=await select(running.id)
  assert.notEqual(winning.holder,running.holder)
  assert.equal(winning.attempt,2)
  assert.equal(winning.quota_day,new Date(now.getTime()-3000+8*3600000).toISOString().slice(0,10))
  const loser=await waitFor(async()=>{
    const operation=await runner.call('GET','/operations/'+accept.operationId)
    return operation.status!=='running'&&operation
  },'旧租约结束')
  assert.equal(loser.status,'failed')
  assert.equal((await select(running.id)).holder,winning.holder)

  await pool.query("UPDATE desk_reviews SET period_key='2026-12-01' WHERE id=$1",[daily.id])
  await pool.query("UPDATE desk_evaluation_items SET updated_at='2026-12-01T14:00:00+08:00' WHERE evaluation_id=$1",[original.id])
  now=new Date('2026-12-07T01:15:00+08:00')
  const dueWeek='W2026-11-30'
  assert.ok((await todoItems(runner)).some(item=>item.target.periodKey===dueWeek))
  const weekly='/reviews/week/'+dueWeek
  periodResponse=input=>{
    const stats=JSON.parse(input.evidence[0].text)
    assert.equal(stats.ratings.total,2)
    const points=JSON.parse(input.evidence[2].text)
    return {summary:'统计到 {{ratings.total}} 条素材评分。',digest:'使用原始统计。',proposals:[],personalIssues:[],
      missingPointIds:points.filter(point=>point.type==='missing').slice(0,1).map(point=>point.id)}
  }
  const week1=await act(runner,weekly)
  periodResponse=undefined
  assert.equal((await runner.call('GET','/reviews/'+week1.id)).summary,'统计到 2 条素材评分。')
  assert.equal((await admin.call('GET','/demands?status=open')).items.find(row=>row.id===demand.id).reviewMentions,3)
  assert.ok(!(await todoItems(runner)).some(item=>item.target.periodKey===dueWeek))
  await runner.call('POST',weekly,{regenerate:true},403,'member-cannot-regenerate')
  await admin.call('POST',weekly,{regenerate:true},422,'no-new-input')
  const newComment=await runner.call('POST','/artifacts/'+work.id+'/comments',{body:'补上本期的新线索。'})
  await pool.query("UPDATE desk_artifact_comments SET created_at='2026-12-04T14:00:00+08:00' WHERE id=$1",[newComment.id])
  const week2=await act(admin,weekly,{regenerate:true})
  assert.notEqual(week1.id,week2.id)
  assert.deepEqual((await admin.call('GET','/reviews?level=week')).items.filter(row=>row.periodKey===dueWeek).map(row=>row.seq),[2,1])
  await admin.call('POST',weekly,{regenerate:true},429,'no-second-regeneration')
  assert.deepEqual(await usage('review-regenerate:week'),[{period:dueWeek,count:1}])

  periodResponse=()=>({summary:'模型提出不同层级的方案。',digest:'跨级方案。',personalIssues:[],proposals:[
    {kind:'ranking',target:{materialId:a.id,op:'promote'},problem:'希望提高复用率。',quotes:[],beforeAfter:{},
      expected:'更多成员可找到素材。',checkMetric:'coverage'}
  ]})
  // A proposal kind the level does not allow is dropped; the review itself completes.
  await act(admin,'/reviews/month/2026-10')
  assert.equal((await admin.call('GET','/proposals')).items.length,0)
  const taskCard='/task-cards/T13'
  const card=await admin.call('GET',taskCard)
  const recommendation=(quotes)=>({kind:'task-card',target:{cardId:card.id,version:card.version},
    problem:'补写如何核对引用。',quotes,beforeAfter:{before:'原指令',after:'补充核对'},expected:'核对结果更明确。',
    checkMetric:'cardVersions'})
  periodResponse=input=>{
    const points=JSON.parse(input.evidence[2].text)
    const quotes=points.filter(point=>problems.includes(point.quote)).map(point=>point.id)
    assert.equal(quotes.length,2)
    return {summary:'本期词条需要复核。',digest:'核对卡片指令。',personalIssues:[],
      proposals:[recommendation([...quotes,quotes[0]]),recommendation(quotes)]}
  }
  await pool.query("UPDATE desk_reviews SET period_key='2026-11-29' WHERE id=$1",[daily.id])
  const month=await act(admin,'/reviews/month/2026-11')
  await pool.query("UPDATE desk_reviews SET period_key='2026-12-01' WHERE id=$1",[daily.id])
  const candidates=(await admin.call('GET','/reviews/'+month.id)).proposals
  assert.ok(candidates.every(row=>row.quotes.length===2 && row.people===1 && row.mentions===1))
  assert.equal(candidates.length,2)
  assert.ok((await todoItems(admin)).some(item=>item.kind==='proposal'&&item.key.endsWith(':pending')))
  await owner.call('GET','/proposals',undefined,403)
  await owner.call('POST','/proposals/'+candidates[0].id+'/decide',{version:candidates[0].version,decision:'approve'},403)
  const approve=(row,key)=>act(admin,'/proposals/'+row.id+'/decide',{version:row.version,decision:'approve'},'done',key)
  const draft=await approve(candidates[0],'approve-candidate')
  assert.equal(draft.status,'candidate-ready')
  const callCount=calls.get(roster[4]).length
  assert.deepEqual(await approve(candidates[0],'approve-candidate'),draft)
  assert.equal(calls.get(roster[4]).length,callCount)
  assert.ok((await todoItems(admin)).some(item=>item.kind==='proposal'&&item.key.endsWith(':candidate-ready')))
  const prepared=await admin.call('GET',taskCard)
  assert.equal(prepared.version,card.version)
  assert.equal(prepared.revision,card.revision)
  assert.ok(prepared.versions.some(row=>row.version===draft.applied.candidateVersion&&row.source==='proposal'&&row.proposalId===draft.id))
  await pool.query("UPDATE desk_proposals SET status='approved',version=version+1 WHERE id=$1",[candidates[1].id])
  const interrupted=(await admin.call('GET','/proposals?status=failed')).items.find(row=>row.id===candidates[1].id)
  const recovered=await approve(interrupted,'approve-after-restart')
  assert.equal(recovered.status,'candidate-ready')
  assert.notEqual(recovered.applied.candidateVersion,draft.applied.candidateVersion)
  await admin.call('POST',taskCard+'/activate',{version:draft.applied.candidateVersion,expectedRevision:card.revision})
  const applied=(await admin.call('GET','/proposals?status=applied')).items.find(row=>row.id===draft.id)
  assert.equal(applied.applied.activatedRevision,card.revision+1)
  assert.equal(applied.applied.priorVersion,card.version)
  await secondAdmin.call('POST',taskCard+'/activate',{version:recovered.applied.candidateVersion,expectedRevision:card.revision+1})
  periodResponse=input=>({summary:'本期复核执行结果。',digest:'检查生效版本。',personalIssues:[],proposals:[
    {kind:'revert',target:{proposalId:applied.id},problem:'尝试撤销已采纳的改版。',quotes:JSON.parse(input.evidence[2].text).slice(0,1).map(point=>point.id),beforeAfter:{},
      expected:'恢复此前生效的内容。',checkMetric:'cardVersions'}
  ]})
  now=new Date('2027-01-01T11:00:00+08:00')
  const later=await act(admin,'/reviews/month/2026-12')
  const [revert]=(await admin.call('GET','/reviews/'+later.id)).proposals
  await admin.call('POST','/proposals/'+revert.id+'/decide',{version:revert.version,decision:'approve'},409)
  assert.equal((await admin.call('GET',taskCard)).revision,card.revision+2)
  assert.equal((await admin.call('GET','/proposals?status=pending')).items.find(row=>row.id===revert.id).version,revert.version)

  const {personal:[personal]}=await admin.call('PUT','/hotspots/directions/topics',{scope:'personal',label:'只在个人方向里跟踪'})
  periodResponse=()=>({summary:'本期复核执行结果。',digest:'按已有计划整理。',proposals:[],
    personalIssues:[{directionId:personal.id,title:'个人方向单独核对'}]})
  const personalReview=await act(admin,'/reviews/year/2025')
  assert.ok((await admin.call('GET','/reviews/'+personalReview.id)).issues.some(row=>row.target.id===personal.id))
  assert.ok(!(await secondAdmin.call('GET','/reviews/'+personalReview.id)).issues.some(row=>row.target.id===personal.id))
  assert.ok(!(await other.call('GET','/issues')).items.some(row=>row.target.id===personal.id))
  periodResponse=undefined

  now=new Date()
  const staleWork=await writer.create('copy',{materials:[materialRef(a),materialRef(b)]})
  const body={items:[score(a,'down',['过时或有错']),score(b,'down',['用不了'])],recommendation:'partial'}
  const scoreRow=await writer.call('PUT',evaluationPath(staleWork),body)
  const staleItem=(await todoItems(owner)).find(item=>item.kind==='material-stale')
  assert.ok(staleItem)
  const brokenItem=(await todoItems(other)).find(item=>item.kind==='material-broken')
  assert.ok(brokenItem)
  await owner.call('POST','/todos/seen',{keys:[staleItem.key]})
  assert.equal((await todoItems(owner)).find(item=>item.key===staleItem.key).seen,true)
  await owner.call('POST','/materials/'+a.id+'/flags/clear',{version:a.version,flag:'stale'})
  assert.ok(!(await todoItems(owner)).some(item=>item.key===staleItem.key))
  await writer.call('PUT',evaluationPath(staleWork),{...body,version:scoreRow.version,
    items:[score(a,'down',['说明看不懂']),score(b,'down',['用不了'])]})
  const newFlag=(await todoItems(owner)).find(item=>item.kind==='material-stale')
  assert.ok(newFlag && !newFlag.seen && newFlag.key!==staleItem.key)
  const revision=await other.call('PATCH','/materials/'+b.id,{version:b.version,body:'修订版说明。'})
  await other.call('POST','/materials/'+b.id+'/publish',{version:revision.version})
  const oldWork=await writer.create('copy',{entry:'blank',materials:[materialRef(b)]})
  await writer.call('PUT',evaluationPath(oldWork),{items:[score(b,'down',['用不了'])]})
  const old=(await todoItems(other)).find(item=>item.kind==='material-old-feedback')
  assert.equal(old.target.version,b.version)
  await owner.call('POST','/todos/complete',{key:old.key},404)
  await other.call('POST','/todos/seen',{keys:[old.key]})
  assert.equal((await todoItems(other)).find(item=>item.key===old.key).seen,true)
  await other.call('POST','/todos/complete',{key:old.key})
  assert.ok(!(await todoItems(other)).some(item=>item.key===old.key))
  const artifact=await writer.call('POST','/artifacts',{title:'待更新的帖子',body:'帖子原文。'})
  const publishedOn=new Date(now.getTime()-16*86400000).toISOString().slice(0,10)
  const post=await writer.call('POST','/artifacts/'+artifact.id+'/posts',
    {platform:'x',url:'https://example.test/stale-review',publishedOn})
  const stalePost=(await todoItems(writer)).find(item=>item.kind==='post-stale')
  assert.equal(stalePost.target.id,post.id)
  await writer.call('POST','/todos/seen',{keys:[stalePost.key]})
  const batch=await writer.call('POST','/posts/'+post.id+'/readings',{readings:[{metric:'views',text:'0'}]},200,'post-review-first-batch')
  assert.ok(!(await todoItems(writer)).some(item=>item.key===stalePost.key))
  now=new Date(now.getTime()+16*86400000)
  assert.ok((await todoItems(writer)).some(item=>item.kind==='post-stale'&&item.key.includes(batch.id)&&!item.seen))
  console.log('周月年和待办：历史保留、指纹与次数、任务卡候选与激活、撤销冲突、个人议题和九类待办通过')
} finally {
  await Promise.all(nodes.map(node=>node.stop()))
  await demo?.stop()
  await rm(directory,{recursive:true,force:true,maxRetries:3})
}

function assertRatingAnonymous(value) {
  if (!value || typeof value!=='object') return
  for (const key of Object.keys(value)) assert.ok(!['rating','reviewerId','evaluationId','upvoters'].includes(key), '暴露了评分字段 '+key)
  for (const child of Object.values(value)) assertRatingAnonymous(child)
}
