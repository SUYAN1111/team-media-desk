import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startDemo } from '../service/demo.ts'
import { archiveHotBoard } from '../service/hotspot-search.ts'
import { fakeMakingNode, makingApi, waitFor } from './team-making-fixture.mjs'

const root=await mkdtemp(join(tmpdir(),'desk-direction-search-'))
const endpoint='/hotspots/directions'
const roster=['测试成员丙','测试成员丁','管理员','并发甲','并发乙','日用量测试']
const calls=[]
const entered=Promise.withResolvers(),release=Promise.withResolvers()
let demo,node,configured=true
const formerToken=process.env.TAVILY_API_KEY
process.env.TAVILY_API_KEY='fixture-basic-search'
const slug=query=>Buffer.from(query).toString('hex').slice(0,90)
const repo=(query,suffix='')=>('public/'+slug(query)+suffix)
const link=(query,suffix='')=>'https://github.com/'+repo(query,suffix)
const codeLink='https://github.com/public/example/blob/main/SKILL.md'
const github=(query,suffix='',isPrivate=false)=>({private:isPrivate,full_name:repo(query,suffix),html_url:link(query,suffix),
  description:query,created_at:'2026-01-02T08:00:00Z'})
const mockRequest=async(input,init={})=>{
  const url=new URL(input), auth=new Headers(init.headers).get('Authorization')
  if (url.host==='api.tavily.com') {
    const {query,search_depth:depth}=JSON.parse(init.body)
    calls.push({source:'tavily',query})
    assert.equal(depth,'basic')
    if (query==='连接发出前失败') throw Object.assign(Error('fixture'),{code:'ENETUNREACH'})
    if (query==='超时请求已发出') throw new DOMException('fixture','TimeoutError')
    return Response.json({results:[{url:link(query)+'#tavily',title:query,content:query}]})
  }
  const query=url.searchParams.get('q')?.replace(/^filename:SKILL\.md /,'').replace(/ is:public$/,'')??''
  if (url.host==='api.github.com') {
    const code=url.pathname.endsWith('/code')
    calls.push({source:code?'code':'github',query,auth})
    assert.equal(url.searchParams.get('per_page'),'10')
    assert.ok(url.searchParams.get('q').endsWith(' is:public'))
    if (query==='慢搜索'&&!code) {entered.resolve();await release.promise}
    if (query==='上游都失败'||query==='项目限流'&&!code) return new Response('',{status:403})
    if (code) {
      assert.ok(url.searchParams.get('q').startsWith('filename:SKILL.md '))
      return Response.json({items:[{name:'SKILL.md',path:'SKILL.md',html_url:codeLink,repository:github('技能示例')}]})
    }
    assert.equal(url.searchParams.get('sort'),'updated')
    return Response.json({items:[github(query),github(query,'-low'),github(query,'-private',true)]})
  }
  assert.equal(url.host,'dshpluginhub.dev')
  calls.push({source:'dsh',query})
  if (query==='上游都失败') return new Response('',{status:429})
  return Response.json({items:[{id:'fixture',name:'DSH · '+query,package:{name:slug(query),source:'npm'},
    links:{detail:link(query)+'#directory'},description:query}]})
}

try {
  demo=await startDemo(root,0,{members:roster,pollHotspots:false,
    hotCapture:{readSource:async()=>({text:'方向结果的完整来源正文。',readBy:'server'})},
    directionSearch:{request:mockRequest,tavilyConfigured:()=>configured}})
  const [memberC,memberD,admin,firstWaiter,secondWaiter,capped]=roster.map(id=>makingApi(demo,id))
  const {pool}=demo
  const url=(suffix='')=>endpoint+suffix
  const view=(actor,scope,topic='')=>actor.call('GET',url('?'+new URLSearchParams({scope,topic})))
  const update=(actor,body,expected=200)=>actor.call('PUT',url('/topics'),body,expected)
  const setting='/settings/capability'
  const limit=async count=>{
    const {versions}=await admin.call('GET',setting)
    return admin.call('PUT',setting+'/searchQuota',{version:versions.searchQuota,value:{tavilyMonthly:count}})
  }
  const operation=async(actor,body,key,status='done',suffix='/search')=>{
    const result=await actor.run(url(suffix),body,key)
    assert.equal(result.status,status,result.problem)
    return result
  }
  const reserve=async(actor,body,key,suffix='/search')=>
    (await actor.call('POST',url(suffix),body,202,key)).operationId
  const done=(actor,id)=>waitFor(async()=>{
    const result=await actor.call('GET','/operations/'+id)
    return result.status!=='running'&&result
  },'搜索 '+id)
  const usage=async(kind,period)=>(await pool.query("SELECT subject,count FROM desk_usage WHERE team_id='demo' AND kind=$1 AND period=$2 ORDER BY subject",
    [kind,period])).rows
  const providerCalls=(source,query)=>calls.filter(row=>row.source===source&&(!query||row.query===query)).length

  await archiveHotBoard(pool,'github-day',[{id:'shared',url:'https://example.test/shared',title:'中文 PPT 排版',summary:'已收录案例'}],new Date())
  await update(memberC,{scope:'team',label:'中文 PPT 排版'},403)
  const {team:[firstTopic]}=await update(admin,{scope:'team',label:'中文 PPT 排版'})
  const {team:group}=await update(admin,{scope:'team',label:'可编辑封面'})
  const secondTopic=group.find(row=>row.id!==firstTopic.id)
  const {personal:[privateTopic]}=await update(memberC,{scope:'personal',label:'中文 PPT 排版'})
  assert.deepEqual((await view(memberD,'team')).team,group)
  assert.deepEqual((await view(memberD,'personal')).personal,[])
  assert.equal((await view(memberC,'personal')).items[0].audience,'team')
  assert.deepEqual(calls,[])
  await update(memberC,{scope:'personal',id:privateTopic.id,active:false})
  assert.deepEqual((await view(memberC,'personal')).items,[])
  await memberC.call('POST',url('/search'),{scope:'personal',topic:privateTopic.id},422,'inactive-topic')
  await update(memberC,{scope:'personal',id:privateTopic.id,active:true})

  await limit(1)
  const {quota:initial}=await view(memberC,'team')
  assert.deepEqual(await usage('tavily',initial.month),[])
  const key='first-team-search',body={scope:'team'}
  const searchId=await reserve(memberC,body,key)
  assert.equal(await reserve(memberC,body,key),searchId)
  await memberC.call('POST',url('/search'),{scope:'team',topic:firstTopic.id},409,key)
  const first=await done(memberC,searchId)
  assert.equal(first.status,'done',first.problem)
  assert.equal(first.result.count,4)
  assert.match(first.result.errors.join(' '),/Tavily 额度已用完/)
  assert.equal(providerCalls('tavily',firstTopic.label),1)
  assert.equal(providerCalls('tavily',secondTopic.label),0)
  assert.deepEqual(await usage('tavily',initial.month),[{subject:'team',count:1}])
  assert.deepEqual(await usage('search',initial.today),[{subject:'测试成员丙',count:1}])
  const {rows:[registered]}=await pool.query('SELECT registration FROM desk_operations WHERE id=$1',[searchId])
  assert.deepEqual(registered.registration.credits,[{topicId:firstTopic.id,state:'dispatched'},{topicId:secondTopic.id,state:'unavailable'}])
  const shared=await view(memberD,'team')
  assert.equal(shared.items.filter(item=>item.searchId===searchId&&item.screen===null).length,4)
  assert.equal(shared.modelOnline,false)
  assert.equal(shared.pendingScreen,true)
  assert.equal(providerCalls('code'),0)

  await pool.query("INSERT INTO desk_records(team_id,id,kind,author_id,title,subtype,data,created_at) VALUES("+
    "'demo','prior-capture','idea','管理员','早于搜索','note',$1::jsonb,now()-interval '1 day')",
    [JSON.stringify({source:{sourceKey:'GitHub:'+repo(secondTopic.label)}})])
  const metric=async()=>(await memberD.call('GET','/metrics?ids=directionRetention')).items[0].value
  assert.equal(await metric(),0,'历史灵感早于展示时不计入留存')
  const screenCalls=[]
  node=await fakeMakingNode(demo,'测试成员丁',{calls:screenCalls,respond(_task,input){
    assert.ok(input.system.includes('{items:[{url,relevance,reason,kind}]}'))
    return {items:input.payload.urls.map(url=>({url,relevance:url.endsWith('-low')?'low':'high',reason:'按用途核对',kind:'教程'}))}
  }})
  await memberD.call('POST',url('/screen-pending'),{scope:'personal',topic:privateTopic.id},404,'private-denied')
  const completed=await operation(memberD,{scope:'team',topic:firstTopic.id},'screen-offline-result','done','/screen-pending')
  assert.equal(completed.result.count,2)
  assert.equal(screenCalls.length,1)
  const firstView=await view(memberD,'team',firstTopic.id)
  assert.ok(firstView.items.some(item=>item.screen?.relevance==='high'))
  assert.ok(!firstView.items.some(item=>item.url===link(firstTopic.label,'-low')))
  const {rows:screened}=await pool.query("SELECT relevance,shown,screen_run_id FROM desk_direction_exposures "+
    "WHERE search_id=$1 AND topic_id=$2 ORDER BY relevance",[searchId,firstTopic.id])
  assert.deepEqual(screened.map(row=>[row.relevance,row.shown]),[['high',true],['low',false]])
  assert.ok(screened.every(row=>row.screen_run_id))
  const chosen=firstView.items.find(item=>item.screen?.relevance==='high')
  const capture=await memberD.call('POST','/hotspots/capture',{ref:{provider:chosen.provider,id:chosen.id,url:chosen.url}},200,'metric-capture')
  assert.equal(capture.idea.data.source.sourceKey,chosen.sourceKey)
  assert.equal(capture.idea.body,'方向结果的完整来源正文。')
  assert.equal(await metric(),1/3,'四条候选中三条展示，之后收进灵感一条')

  await limit(2)
  const race=await Promise.all([
    reserve(firstWaiter,{query:'竞争额度甲'},'quota-one'),
    reserve(secondWaiter,{query:'竞争额度乙'},'quota-two')
  ])
  const finished=await Promise.all([done(firstWaiter,race[0]),done(secondWaiter,race[1])])
  assert.ok(finished.every(item=>item.status==='done'))
  assert.equal(providerCalls('tavily','竞争额度甲')+providerCalls('tavily','竞争额度乙'),1)
  assert.deepEqual(await usage('tavily',initial.month),[{subject:'team',count:2}])
  assert.equal((await view(firstWaiter,'personal')).items.length,2)
  assert.ok(!(await view(memberC,'personal')).items.some(item=>item.url===link('竞争额度甲')))
  await memberC.call('POST',url('/screen-pending'),{scope:'personal',topic:privateTopic.id},202,'own-scope-accepted')

  await limit(4)
  const pre=await operation(admin,{query:'连接发出前失败'},'before-send-refunded')
  assert.match(pre.result.errors.join(' '),/Tavily/)
  assert.deepEqual(await usage('tavily',initial.month),[{subject:'team',count:2}])
  await operation(admin,{query:'超时请求已发出'},'after-send-charged')
  assert.deepEqual(await usage('tavily',initial.month),[{subject:'team',count:3}])
  configured=false
  const priv=await operation(memberC,{scope:'team',query:'仅测试成员丙第一次私人问题'},'private-one')
  assert.equal(priv.result.scope,'personal')
  assert.equal((await view(memberC,'personal')).items.filter(item=>item.audience==='personal').length,2)
  assert.ok(!(await view(memberD,'team')).items.some(item=>item.url===link('仅测试成员丙第一次私人问题')))
  assert.equal((await memberD.call('GET',url('?scope=personal&q=仅测试成员丙'))).items.length,0)
  await operation(memberC,{query:'仅测试成员丙第二次私人问题'},'private-two')
  const privateNow=(await memberC.call('GET',url('?scope=personal&q=仅测试成员丙'))).items
  assert.equal(privateNow.length,2)
  assert.ok(privateNow.every(row=>row.summary==='仅测试成员丙第二次私人问题'))
  assert.deepEqual(await usage('tavily',initial.month),[{subject:'team',count:3}])

  const slow=await reserve(memberC,{query:'慢搜索'},'slow-durable')
  await entered.promise
  assert.equal(await reserve(memberC,{query:'慢搜索'},'slow-durable'),slow)
  await memberC.call('POST',url('/search'),{query:'不同内容'},409,'slow-durable')
  release.resolve()
  assert.equal((await done(memberC,slow)).status,'done')
  assert.equal(providerCalls('github','慢搜索'),1)
  const failed=await reserve(memberC,{query:'上游都失败'},'all-failed')
  assert.equal((await done(memberC,failed)).status,'failed')
  assert.equal(await reserve(memberC,{query:'上游都失败'},'all-failed'),failed)
  assert.equal(providerCalls('github','上游都失败'),1)

  const {versions}=await admin.call('GET',setting)
  await admin.call('PUT',setting+'/githubToken',{version:versions.githubToken,token:'fixture-github-readonly'})
  const alternate=await operation(admin,{query:'项目限流'},'github-partial')
  assert.ok(alternate.result.count>=1)
  assert.match(alternate.result.errors.join(' '),/GitHub 项目搜索请求限流/)
  assert.equal(providerCalls('code','项目限流'),1)
  assert.ok(calls.filter(row=>row.source==='code').every(row=>row.auth==='Bearer fixture-github-readonly'))
  assert.ok(!(await view(admin,'personal')).items.some(item=>item.url.endsWith('-private')))
  assert.ok((await view(admin,'personal')).items.some(item=>item.url===codeLink))
  await admin.call('GET','/hotspots?source=tavily&query=不得绕过次数',undefined,410)

  for (let i=0;i<10;i++) await operation(capped,{query:'每日次数 '+i},'daily-'+i)
  await capped.call('POST',url('/search'),{query:'第十一次'},429,'daily-11')
  assert.equal(providerCalls('github','第十一次'),0)
  assert.equal((await view(capped,'personal')).quota.daily.used,10)
  console.log('热点方向：团队权限与个人隔离、多来源和去重、两本账、原操作重放、限流降级、T15 补筛、留存 1/3 和每日第 11 次拒绝通过')
} finally {
  release.resolve()
  await node?.stop()
  await demo?.stop()
  if (formerToken===undefined) delete process.env.TAVILY_API_KEY
  else process.env.TAVILY_API_KEY=formerToken
  await rm(root,{recursive:true,force:true,maxRetries:3})
}
