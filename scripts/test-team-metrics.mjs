import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startDemo } from '../service/demo.ts'
import { makingApi } from './team-making-fixture.mjs'
import { runTeamNativeAction } from '../src/team-native-actions.js'
import { defaultTeamMetrics } from '../service/metrics.ts'

const directory=await mkdtemp(join(tmpdir(),'desk-metrics-'))
const month={from:'2024-06-01',to:'2024-06-30'}
const at=(day,month='06')=>'2024-'+month+'-'+String(day).padStart(2,'0')+'T09:00:00+08:00'
const apiPath=(path,query)=>path+'?'+new URLSearchParams(query)
const values=body=>Object.fromEntries(body.items.map(row=>[row.id,row.value]))
let demo
try {
  demo=await startDemo(directory,0,{members:['甲','乙','管理员'],pollHotspots:false})
  const {pool}=demo
  const a=makingApi(demo,'甲'),b=makingApi(demo,'乙'),c=makingApi(demo,'管理员')
  const sql=(query,args=[])=>pool.query(query,args)
  async function record(id,kind,author,subtype,created,{data={},archived=null,published=null}={}) {
    await sql("INSERT INTO desk_records(team_id,id,kind,author_id,subtype,title,data,created_at,archived_at,first_published_at) "+
      "VALUES('demo',$1,$2,$3,$4,$1,$5::jsonb,$6,$7,$8)",[id,kind,author,subtype,JSON.stringify(data),created,archived,published])
  }
  async function activity(metric,source,owner,actor,time,{draft='',origin=''}={}) {
    await sql("INSERT INTO desk_activity(team_id,metric,source_id,draft_id,owner_id,actor_id,origin,happened_at) "+
      "VALUES('demo',$1,$2,$3,$4,$5,$6,$7)",[metric,source,draft,owner,actor,origin,time])
  }

  for (const [id,author,kind,created,archived] of [
    ['a','甲','experience',at(30,'05'),null], ['b','甲','prompt',at(4),null],
    ['c','甲','file',at(1,'05'),at(31,'05')], ['d','乙','template',at(5),at(12)],
    ['e','乙','workflow',at(10),null], ['f','管理员','skill',at(10),null]
  ]) {
    const published=id==='f'?null:created
    await record(id,'material',author,kind,created,{published,archived,data:id==='b'?{ideaSource:{authorId:'甲'}}:{}})
    if (published) await activity('materials',id,author,author,created)
  }
  for (const [id,author,format,created,returned,ref] of [
    ['m1','乙','post',at(30,'05'),at(4),['a','b']],
    ['m2','甲','copy',at(3),at(8),['a','b']],
    ['m3','管理员','post',at(10),null,['d']],
    ['m4','管理员','ppt',at(11),at(2,'07'),['a']],
    ['m5','甲','copy',at(12),at(15),[]]
  ]) {
    const entry=id==='m3'?'blank':'ai'
    await record(id,'artifact',author,'article',created,{data:{making:{entry,format,returned:!!returned},
      materials:ref.map(id=>({id,version:1}))}})
    await sql("INSERT INTO desk_versions(team_id,id,version,snapshot) VALUES('demo',$1,1,$2::jsonb)",[id,
      JSON.stringify({id,title:id,entityType:'artifact',kind:'article',version:1,authorId:author,body:'冻结正文',data:{}})])
    await sql("INSERT INTO desk_makings(team_id,id,author_id,brief,entry) VALUES('demo',$1,$2,'制作',$3)",[id,author,entry])
    if (returned) await activity('artifacts',id,author,author,returned)
  }
  for (const [source,owner,actor,day,draft] of [
    ['a','甲','乙',3,'m1'], ['a','甲','甲',4,'m2'], ['b','甲','管理员',11,'m3'], ['d','乙','管理员',12,'m4']
  ]) await activity('materialUses',source,owner,actor,at(day),{draft})
  for (const flag of ['stale','broken']) await sql("INSERT INTO desk_material_flags(team_id,id,material_id,flag,material_version,raised_by_kind) "+
    "VALUES('demo',$1,'a',$1,1,'evaluation')",[flag])

  for (const [id,artifact,author,recommendation,body,created,firstText,updatedText] of [
    ['e1','m1','乙','fit','使用说明准确',at(4),at(4),at(4)],
    ['e2','m2','甲','partial','七月又补过文字',at(8),at(8),at(3,'07')],
    ['e3','m3','管理员',null,'',at(12),null,at(12)],
    ['e4','m4','管理员','unfit','七月的文字',at(2,'07'),at(2,'07'),at(2,'07')]
  ]) await sql("INSERT INTO desk_evaluations(team_id,id,artifact_id,author_id,recommendation,body,created_at,first_text_at,text_updated_at) "+
    "VALUES('demo',$1,$2,$3,$4,$5,$6,$7,$8)",[id,artifact,author,recommendation,body,created,firstText,updatedText])
  for (const [e,m,rating,reasons,when] of [
    ['e1','a','up',[],at(4)], ['e1','b','mid',['不相关'],at(4)],
    ['e2','a','down',['不相关'],at(11)], ['e2','b','up',[],at(11)],
    ['e3','d','down',['质量不够'],at(12)], ['e4','a','up',[],at(2,'07')]
  ]) await sql("INSERT INTO desk_evaluation_items(team_id,evaluation_id,material_id,material_version,rating,reasons,updated_at) "+
    "VALUES('demo',$1,$2,1,$3,$4,$5)",[e,m,rating,reasons,when])
  for (const [id,who,day] of [['m2','乙',9],['m5','管理员',16]]) await sql(
    "INSERT INTO desk_artifact_likes(team_id,artifact_id,user_id,created_at) VALUES('demo',$1,$2,$3)",[id,who,at(day)])
  for (const [id,artifact,who] of [['comment1','m1','甲'],['comment2','m2','乙'],['comment3','m2','甲']]) await sql(
    "INSERT INTO desk_artifact_comments(team_id,artifact_id,id,version,author_id,body,created_at) VALUES('demo',$1,$2,1,$3,'署名评论',$4)",
    [artifact,id,who,at(16)])
  await sql("INSERT INTO desk_versions(team_id,id,version,snapshot) VALUES('demo','a',1,'{}'),('demo','b',1,'{}')")
  for (const [id,material,who] of [['n1','a','乙'],['n2','a','甲'],['n3','b','管理员']]) await sql(
    "INSERT INTO desk_material_feedback(team_id,material_id,id,version,author_id,body,created_at) VALUES('demo',$1,$2,1,$3,'署名心得',$4)",
    [material,id,who,at(8)])

  for (const [id,author,origin,date,data] of [
    ['original','甲','original',at(3),{}],
    ['hot','乙','hot',at(11),{source:{type:'hot',sourceKey:'kept'}}],
    ['copy','管理员','copy',at(10),{origin:{authorId:'甲',id:'original'}}]
  ]) {
    await record(id,'idea',author,'note',date,{data,published:date})
    await activity('ideas',id,author,author,date,{origin})
  }
  const chat=await runTeamNativeAction({action:'create_idea',input:{title:'Work 中写的新灵感',body:'完整正文'},grant:{callId:'m6-chat'},
    request:async (path,opts)=>{
      assert.equal(opts.headers['x-desk-origin'],'work-chat')
      const response=await demo.app.inject({method:opts.method,url:'/v1/teams/demo'+path,
        headers:{...opts.headers,authorization:'Bearer '+c.token},payload:opts.body})
      return new Response(response.body,{status:response.statusCode})
    }})
  const [chatEntry]=(await sql("SELECT origin FROM desk_activity WHERE metric='ideas' AND source_id=$1",[chat.id])).rows
  assert.equal(chatEntry.origin,'chat')
  await sql("UPDATE desk_activity SET happened_at=$1 WHERE metric='ideas' AND source_id=$2",[at(12),chat.id])
  await activity('ideaUses','original','甲','管理员',at(10),{draft:'m3'})
  await activity('ideaUses','original','甲','甲',at(11),{draft:'m2'})
  await sql("INSERT INTO desk_hot_idea_notes(team_id,idea_id,id,author_id,body,visibility,first_public_at,modified_at) "+
    "VALUES('demo','hot','hotnote','乙','公开文字','public',$1,$2)",[at(4),at(1,'07')])

  await sql("INSERT INTO desk_connections(id,team_id,owner_id,platform,label,target_id,secret) "+
    "VALUES('channel','demo','乙','telegram','测试旧频道','-1001','fixture')")
  await sql("INSERT INTO desk_deliveries(id,team_id,owner_id,artifact_id,artifact_version,connection_id,body,request_id,scheduled_at,status,actual_at,receipt) "+
    'VALUES($1,$2,$3,$4,1,$5,$6,$1,$7,$8,$7,$9::jsonb)',
    ['d-old','demo','乙','m1','channel','旧投递',at(1),'sent',JSON.stringify({ids:['91']})])
  await sql("INSERT INTO desk_posts(team_id,id,artifact_id,artifact_version,owner_id,platform,platform_name,url,published_on,created_at,origin) "+
    "VALUES('demo','x','m2',1,'甲','x','X','https://example.test/x','2024-06-02',$1,'manual'),"+
    "('demo','other','m5',1,'甲','other','知乎','https://example.test/other','2024-06-07',$2,'manual')",[at(6),at(8)])
  for (const [post,batch,metric,value,approximate,day] of [
    ['x','x1','views',100,false,3],['x','x2','likes',0,false,5],['x','x3','views',150,true,11],['x','x3','comments',5,false,11],
    ['other','o1','views',20,true,9]
  ]) await sql("INSERT INTO desk_post_readings(team_id,post_id,batch_id,metric,value,approximate,observed_at,recorded_by) "+
    "VALUES('demo',$1,$2,$3,$4,$5,$6,'甲')",[post,batch,metric,value,approximate,at(day)])
  for (const [day,metric,value] of [[7,'views',40],[8,'likes',3],[8,'views',null],[12,'views',60]]) await sql(
    "INSERT INTO desk_observations(delivery_id,source,metric,boundary,observed_at,value) VALUES('d-old','telegram',$1,$2,$2,$3)",
    [metric,at(day),value])

  async function run(id,card,version,revision,status,subject='',kind='') {
    await sql("INSERT INTO desk_ai_runs(team_id,id,card_id,card_version,code_revision,params,actor_id,subject_id,subject_kind,status,created_at) "+
      "VALUES('demo',$1,$2,$3,$4,'{}','甲',$5,$6,$7,$8)",[id,card,version,revision,subject,kind,status,at(7)])
  }
  await run('t2a','T2',1,1,'ok')
  await run('t2failed','T2',1,1,'failed')
  await run('t2b','T2',1,2,'ok')
  await run('t4','T4',2,1,'ok','m1','making')
  await run('t4unused','T4',2,1,'ok','m5','making')
  await run('t5','T5',3,1,'ok','m3','making')
  await run('t5b','T5',3,1,'ok','m4','making')
  for (const id of ['T6','T7','T8','T9']) await run(id,id,1,1,'ok','m1','making')
  for (const id of ['T10','T11','T12']) await run(id,id,1,1,'ok','reviewed','review')
  for (const [id,runId,used] of [['published','t2a',at(20)],['deleted-draft','t2a',null],['private-draft','t2b',null]])
    await sql("INSERT INTO desk_candidate_facts(team_id,draft_id,run_id,card_version,kind,owner_id,created_at,published_at) "+
      "VALUES('demo',$1,$2,1,'prompt','甲',$3,$4)",[id,runId,at(7),used])
  await sql("INSERT INTO desk_recommendations(team_id,id,artifact_id,format,run_id,card_version,candidates,items,try_new,chosen,chosen_at,created_at) "+
    "VALUES('demo','rec-1','m1','post','t4',2,'[]',$1::jsonb,'[\"d\"]',$2::jsonb,$3,$3),"+
    "('demo','rec-2','m5','copy','t4unused',2,'[]',$1::jsonb,'[]',NULL,NULL,$3)",
    [JSON.stringify([{id:'a'},{id:'b'}]),JSON.stringify([{id:'a'},{id:'d'}]),at(7)])
  for (const key of ['kept','reject-1','reject-2','reject-3','hidden']) await sql(
    "INSERT INTO desk_direction_exposures(team_id,search_id,owner_id,topic_id,source_key,provider,shown,shown_at) "+
    "VALUES('demo','direction-run','乙','direction',$1,'github',$2,$3)",[key,key!=='hidden',at(10)])
  await sql("INSERT INTO desk_reviews(team_id,id,level,period_key,status,generated_by,watermark_from,watermark_to) "+
    "VALUES('demo','reviewed','week','W2024-06-03','done','甲',$1,$2)",[at(3),at(9)])
  await sql("INSERT INTO desk_issues(team_id,id,review_id,title,action,to_user,target_kind,people,specific,status,adopted_at) "+
    "VALUES('demo','future-adoption','reviewed','日后采纳','修正示例','乙','material',1,true,'verified',$1),"+
    "('demo','open-issue','reviewed','尚未采纳','改示例','乙','material',1,true,'open',NULL)",[at(3,'07')])

  // Literal expected values for all 29 rows. Rates use the independently counted fixture cohorts.
  const query={...month,person:''}
  const team=await a.call('GET',apiPath('/metrics',query))
  assert.deepEqual(values(team),{
    materialsPublished:3, usedByOthers:3, usedBySelf:1, distinctUsers:3, coverage:3/4,
    materialUps:2, materialShare:2/4, flaggedMaterials:1, feedbackReceived:2,
    makings:4, returnRate:3/4, artifactLikes:2, likedRate:2/3, artifactComments:2, postsRegistered:2,
    ideas:4, ideasToMaterials:1, publicNotes:1, ideaReused:2,
    evaluationRate:2/3, textFeedback:8, demandsRaised:0, demandsMet:0, adoptedSuggestions:0,
    recommendHit:1/2, recommendMiss:1/2, candidateAdoption:1/3, directionRetention:1/4,
    cardVersions:[
      ...['T10','T11','T12'].map(cardId=>({cardId,cardVersion:1,codeRevision:1,runs:1,successRate:1,signal:{issueAdoption:1/2}})),
      {cardId:'T2',cardVersion:1,codeRevision:1,runs:2,successRate:1/2,signal:{adoption:1/2}},
      {cardId:'T2',cardVersion:1,codeRevision:2,runs:1,successRate:1,signal:{adoption:0}},
      {cardId:'T4',cardVersion:2,codeRevision:1,runs:2,successRate:1,signal:{hit:1/2,recommendations:{fit:1,partial:0,unfit:0}}},
      {cardId:'T5',cardVersion:3,codeRevision:1,runs:2,successRate:1,signal:{returnRate:1/2}},
      ...['T6','T7','T8','T9'].map(cardId=>({cardId,cardVersion:1,codeRevision:1,runs:1,successRate:1,signal:{returnRate:1}}))
    ]
  })
  const metric=id=>team.items.find(item=>item.id===id)
  assert.deepEqual(metric('ideas').breakdown,{original:1,hot:1,copy:1,chat:1})
  assert.deepEqual(metric('makings').breakdown,{copy:2,post:1,ppt:1})
  const {items:catalog}=await a.call('GET','/metrics/catalog')
  assert.equal(catalog.length,29)
  assert.deepEqual(['A','B','C'].map(key=>catalog.filter(d=>d.scope===key).length),[17,6,6])
  assert.ok(catalog.every(item=>item.note && !Object.hasOwn(item,'compute')))
  const firstWeek=values(await a.call('GET',apiPath('/metrics',{from:'2024-06-01',to:'2024-06-09',person:''})))
  assert.deepEqual([firstWeek.makings,firstWeek.returnRate,firstWeek.materialUps,firstWeek.flaggedMaterials],[1,1,1,1])
  const july=values(await a.call('GET',apiPath('/metrics',{from:'2024-07-01',to:'2024-07-31',person:''})))
  assert.equal(july.publicNotes,0)
  assert.equal(july.textFeedback,1)
  assert.equal(july.returnRate,null)
  const my=await a.call('GET',apiPath('/metrics',{...month,person:'me'}))
  assert.equal(values(my).usedBySelf,1)
  assert.deepEqual(values(my).likedRate,{sampleTooSmall:true})
  assert.equal(values(my).evaluationRate,1/2)
  assert.equal(values(my).likedRate.sampleTooSmall,true)
  for (const id of catalog.filter(row=>row.scope==='C').map(row=>row.id))
    assert.equal(values(my)[id],null)
  for (const visibleAs of [b,c]) {
    const result=await visibleAs.call('GET',apiPath('/metrics',{...month,person:'甲'}))
    assert.equal(values(result).materialsPublished,1)
    const restricted=result.items.filter(item=>item.scope!=='A')
    assert.ok(restricted.every(item=>item.value===null && item.reason))
    assert.equal(values(result).materialUps,2)
    const contributors=await visibleAs.call('GET',apiPath('/metrics/people',{...month,id:'usedByOthers'}))
    assert.deepEqual(contributors.items.map(({id,value})=>[id,value]),[['甲',2],['乙',1],['管理员',0]])
    assert.ok(contributors.items.every(item=>!Object.hasOwn(item,'rank')))
    await visibleAs.call('GET',apiPath('/metrics/people',{...month,id:'materialShare'}),undefined,403)
    await visibleAs.call('GET',apiPath('/metrics/people',{...month,id:'recommendHit'}),undefined,403)
    for (const payload of [contributors,result,team]) {
      assert.doesNotMatch(JSON.stringify(payload),/"(rating|reasons|evaluator|upvoters|reviewerId|materialId)"\s*:/)
      assert.doesNotMatch(JSON.stringify(payload),/使用说明准确|七月又补过文字/)
    }
  }
  await a.call('GET','/metrics?ids=not-real',undefined,422)
  await a.call('GET','/metrics?ids=ideas&from=2024-02-30',undefined,422)
  await a.call('GET','/metrics?ids=ideas&person=not-in-team',undefined,422)

  const cards=(await a.call('GET',apiPath('/posts',{...month,cards:'only'}))).cards
  assert.deepEqual(cards.counts.map(({platformName,count})=>[platformName,count]),[['其他 · 知乎',1],['X',1],['Telegram',1]])
  const group=(rows,platform)=>rows.find(row=>row.platform===platform).items
  assert.deepEqual(group(cards.totals,'x').find(x=>x.metric==='views'),
    {metric:'views',label:'浏览',value:150,approximate:true,oldestOn:'2024-06-11'})
  assert.equal(group(cards.totals,'x').find(x=>x.metric==='likes').value,0)
  assert.deepEqual(group(cards.changes,'other')[0],
    {metric:'views',label:'浏览',value:null,approximate:false,comparable:0,insufficient:1})
  assert.equal(group(cards.changes,'x').find(x=>x.metric==='views').value,50)
  assert.equal(group(cards.changes,'telegram').find(x=>x.metric==='views').value,20)
  assert.equal(cards.stale.count,0)
  assert.equal(group(cards.top,'x')[0].daysAtReading,9)
  assert.equal(group(cards.top,'other')[0].value,20)
  assert.equal(group(cards.top,'telegram')[0].value,60)
  const list=(await a.call('GET',apiPath('/posts',month))).rows
  assert.deepEqual(list.map(row=>[row.platform,row.readingCount]),[['other',1],['x',3],['telegram',3]])

  const trend=(chart,range='month',extra={})=>a.call('GET',apiPath('/metrics/trends',{chart,range,at:'2024-06-30',...extra}))
  const trend1=await trend(1)
  assert.equal(trend1.unit,'week')
  assert.deepEqual(trend1.points.map(({from,to})=>[from,to]),[
    ['2024-06-01','2024-06-02'],['2024-06-03','2024-06-09'],['2024-06-10','2024-06-16'],
    ['2024-06-17','2024-06-23'],['2024-06-24','2024-06-30']
  ])
  assert.deepEqual(trend1.points.map(p=>[p.values.materialsPublished,p.values.usedByOthers]),[[0,0],[2,1],[1,2],[0,0],[0,0]])
  assert.equal(trend1.points.reduce((sum,p)=>sum+p.values.usedByOthers,0),3)
  const trend2=await trend(2)
  assert.deepEqual(trend2.points.map(({values})=>[values.up,values.mid,values.down]),[[0,0,0],[1,1,0],[1,0,2],[0,0,0],[0,0,0]])
  const privateChart=await trend(2,'month',{person:'me'})
  assert.ok(privateChart.reason && !privateChart.points.length)
  const trend3=await trend(3)
  assert.deepEqual(trend3.points.map(p=>p.values.total),[0,1,3,0,0])
  assert.deepEqual(trend3.points.map(p=>p.values.returnRate),[null,1,2/3,null,null])
  assert.deepEqual(trend3.points.map(p=>p.values.formats),[{},{copy:1},{copy:1,post:1,ppt:1},{},{}])
  assert.ok((await trend(3,'month',{person:'乙'})).points.every(point=>point.values.returnRate===null))
  const trend4=await trend(4)
  assert.deepEqual(trend4.points.map(({values})=>[values.ideas,values.materials,values.artifacts]),
    [[0,0,0],[1,2,2],[3,1,1],[0,0,0],[0,0,0]])
  assert.deepEqual((await trend(4,'year')).points[5].values,{ideas:4,materials:3,artifacts:3})
  const trend5=await trend(5)
  const inventory=({values})=>[values.experience,values.prompt,values.file,values.template,values.workflow,values.skill,values.plugin]
  assert.deepEqual(trend5.points.map(inventory),[[1,0,0,0,0,0,0],[1,1,0,1,0,0,0],
    [1,1,0,0,1,0,0],[1,1,0,0,1,0,0],[1,1,0,0,1,0,0]])
  const year5=await trend(5,'year')
  assert.equal(year5.unit,'month')
  assert.deepEqual(inventory(year5.points[5]),[1,1,0,0,1,0,0])

  // One real edit moves only its score timestamp, while a text edit preserves its first occurrence.
  const next=await b.call('PUT','/artifacts/m1/evaluation',{version:1,recommendation:'fit',body:'后来填写的内容',
    items:[{materialId:'a',rating:'down',reasons:['质量不够']},{materialId:'b',rating:'mid',reasons:['不相关']}]})
  assert.equal(next.version,2)
  const edited=values(await b.call('GET',apiPath('/metrics',{...month,person:''})))
  assert.equal(edited.materialUps,1)
  assert.equal(edited.materialShare,1/3)
  assert.equal(edited.textFeedback,8)
  const {rows:times}=await pool.query("SELECT material_id,updated_at FROM desk_evaluation_items WHERE evaluation_id='e1' ORDER BY material_id")
  assert.notEqual(new Date(times[0].updated_at).toISOString(),new Date(at(4)).toISOString())
  assert.equal(new Date(times[1].updated_at).toISOString(),new Date(at(4)).toISOString())
  await c.call('PUT','/artifacts/m3/evaluation',{version:1,body:' \r\n\t ',items:[{materialId:'d',rating:'down',reasons:['质量不够']}]})
  assert.equal((await sql("SELECT first_text_at FROM desk_evaluations WHERE id='e3'")).rows[0].first_text_at,null)
  const daily=await defaultTeamMetrics(pool,'demo')
  assert.equal(daily.items.length,29)
  const realTime=await a.call('GET',apiPath('/metrics',{from:daily.from,to:daily.to,person:''}))
  assert.deepEqual(daily.items,realTime.items)
  console.log('数据台：手算 29 项、5 张外部卡、5 张趋势、回传分母、累计期末、可见范围与匿名通道通过')
} finally {
  await demo?.stop()
  await rm(directory,{recursive:true,force:true,maxRetries:3})
}
