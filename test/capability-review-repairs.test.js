import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startDemo } from '../service/demo.ts'
import { teamClock } from '../service/team-time.ts'
import { fakeMakingNode, makingApi } from '../scripts/team-making-fixture.mjs'
import { evaluationPath, materialRef, privateQuote, publishReviewMaterial, reviewReply, score } from '../scripts/team-review-fixture.mjs'

async function fixture(run) {
  const root=await mkdtemp(join(tmpdir(),'desk-review-repairs-'))
  const members=['作者','素材所有人','旁观','管理员']
  let demo, node
  let now=new Date(Date.now()+2000)
  let reply=reviewReply
  const calls=[]
  try {
    demo=await startDemo(root,0,{members,pollHotspots:false,reviewClock:(db,team)=>teamClock(db,team,now)})
    node=await fakeMakingNode(demo,members[3],{calls,respond:(task,input)=>reply(task,input)})
    const [writer,owner,other,admin]=members.map(id=>makingApi(demo,id))
    await run({writer,owner,other,admin,pool:demo.pool,calls,
      clock:value=>{now=value?new Date(value):new Date(Date.now()+2000)},
      respond:handler=>{reply=handler}})
  } finally {
    await node?.stop()
    await demo?.stop()
    await rm(root,{recursive:true,force:true,maxRetries:3})
  }
}

async function completed(admin,path) {
  const execution=await admin.run(path,{})
  assert.equal(execution.status,'done',execution.problem)
  return execution.result.id
}

test('IR-01 historical restricted quote survives replacement without becoming public',()=>fixture(async ({writer,owner,other,admin,pool,calls,clock})=>{
  const material=await publishReviewMaterial(owner,'受限意见的目标素材')
  const work=await writer.create('copy',{entry:'blank',materials:[materialRef(material)]})
  const original=await writer.call('PUT',evaluationPath(work),{
    items:[score(material,'up')],body:privateQuote,restricted:true,targetMaterialIds:[material.id]
  })
  clock()
  const activeDay=await completed(admin,'/reviews/day')
  const oldIssue=(await owner.call('GET','/reviews/'+activeDay)).issues.find(issue=>issue.quotes.some(quote=>quote.text===privateQuote))
  assert.ok(oldIssue)
  const publicText='这是替换后的全新公开建议。'
  await writer.call('PUT',evaluationPath(work),{version:original.version,items:original.items,body:publicText,restricted:false})
  assert.ok(!(await other.call('GET','/reviews/'+activeDay)).issues.some(issue=>issue.id===oldIssue.id))
  for (const user of [writer,owner,admin])
    assert.ok((await user.call('GET','/reviews/'+activeDay)).issues.some(issue=>issue.id===oldIssue.id))
  const quote=oldIssue.quotes.find(quote=>quote.text===privateQuote)
  const quotePath='/review-sources/evaluation/'+original.id+'?pointId='+quote.id
  assert.equal((await owner.call('GET',quotePath)).body,privateQuote)
  await other.call('GET',quotePath,undefined,404)
  assert.ok((await owner.call('GET','/todos')).items.some(row=>row.target.id===oldIssue.id))
  assert.ok((await writer.call('GET','/my-feedback-results')).items.some(row=>row.text===privateQuote))
  clock()
  const newerDay=await completed(admin,'/reviews/day')
  assert.ok((await other.call('GET','/reviews/'+newerDay)).issues.some(issue=>issue.quotes.some(item=>item.text===publicText)))
  await pool.query("UPDATE desk_reviews SET period_key=CASE WHEN id=$1 THEN '2026-11-30' ELSE '2026-12-01' END WHERE id IN ($1,$2)",[activeDay,newerDay])
  clock('2026-12-08T12:00:00+08:00')
  await completed(admin,'/reviews/week/W2026-11-30')
  const wire=JSON.stringify(calls.at(-1).input)
  assert.ok(wire.includes(publicText))
  assert.ok(!wire.includes(privateQuote))
}))

test('IR-06 yearly review receives per-direction effects and proposals from the actual report year',()=>fixture(async ({admin,owner,pool,calls,clock})=>{
  await pool.query("INSERT INTO desk_hot_directions(team_id,owner_id,id,key,label) VALUES "+
    "('demo','','team-good','team-good','效果好的方向'),('demo','','team-zero','team-zero','没有留存的方向'),"+
    "('demo','管理员','mine','mine','个人方向'),('demo','素材所有人','peer','peer','隐私方向')")
  for (const [scope,topic] of [['','team-good'],['','team-zero'],['管理员','mine'],['素材所有人','peer']])
    for (let i=0;i<(scope?1:10);i++) {
      const sourceKey=topic+'-'+i
      await pool.query("INSERT INTO desk_direction_exposures(team_id,search_id,owner_id,topic_id,source_key,provider,shown_at) "+
        "VALUES('demo',$1,$2,$3,$1,'github','2024-06-01T12:00Z')",[sourceKey,scope,topic])
      if (topic==='team-good' && i<8) {
        const idea=await owner.call('POST','/ideas',{title:'收录方向 '+i,body:'方向样本。'})
        await pool.query("UPDATE desk_records SET created_at='2024-06-02T12:00Z',data=jsonb_set(data,'{source}',jsonb_build_object('sourceKey',$2::text)) WHERE id=$1",[idea.id,sourceKey])
        await pool.query("UPDATE desk_activity SET happened_at='2024-06-02T12:00Z' WHERE team_id='demo' AND source_id=$1",[idea.id])
      }
    }
  for (const [id,year] of [['prev','2023'],['inside','2024'],['next','2025']]) {
    await pool.query("INSERT INTO desk_proposals(team_id,id,review_id,kind,target,problem,check_metric,status,applied_at) "+
      "VALUES('demo',$1,'fixture','direction','{}','方向调整','ideas','applied',$2)",[id,year+'-07-01T09:00Z'])
  }
  clock('2025-08-01T12:00:00+08:00')
  await completed(admin,'/reviews/year/2024')
  const {input}=calls.at(-1)
  const stats=JSON.parse(input.evidence[0].text)
  assert.deepEqual(stats.directionEffects.map(({id,shown,retained,rate})=>[id,shown,retained,rate]),
    [['team-good',10,8,0.8],['team-zero',10,0,0]])
  assert.deepEqual(input.payload.personalDirectionEffects.map(row=>row.id),['mine'])
  assert.equal(JSON.stringify(input).includes('隐私方向'),false)
  assert.deepEqual(stats.proposalChecks.map(({id,metric,before,after})=>[id,metric,before,after]),[['inside','ideas',8,0]])
}))

test('IR-07 an empty-evidence card proposal never enters approval',()=>fixture(async ({admin,respond,pool,clock})=>{
  const card=await admin.call('GET','/task-cards/T5')
  respond(()=>({summary:'建议查看文本规则。',digest:'缺少引文。',personalIssues:[],proposals:[{
    kind:'task-card',target:{cardId:'T5',version:card.version},quotes:[],problem:'需要改规则。',
    beforeAfter:{before:'一',after:'二'},expected:'改进。',checkMetric:'cardVersions'
  }]}))
  clock('2026-12-02T09:00:00+08:00')
  // The review itself is kept; only the proposal without quotes is dropped.
  const result=await admin.run('/reviews/month/2026-11',{})
  assert.equal(result.status,'done',result.problem)
  assert.equal((await pool.query("SELECT 1 FROM desk_proposals")).rowCount,0)
}))
