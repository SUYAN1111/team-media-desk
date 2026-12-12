import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startDemo } from '../service/demo.ts'
import { readSource } from '../service/source-reader.ts'
import { collectSource } from '../service/work-source-tasks.ts'
import { startWorkNode } from '../src/work-model-node.js'
import { makingApi, waitFor } from './team-making-fixture.mjs'

const dir=await mkdtemp(join(tmpdir(),'desk-member-sources-'))
const tavily='milestone11-tavily-marker-value-123'
const github='milestone11-github-marker-value-456'
const markers=[tavily,github]
const resolver=async()=>[{address:'8.8.8.8',family:4}]
const json=data=>Response.json(data)
const logs=[], originalWarn=console.warn
let demo,node,mode='member'
const memberTasks=[],serverBoards=[],serverSearch=[],serverReads=[]
const article='https://example.test/l11-article'
const board='/hotspots/boards/hn'
const search='/hotspots/directions/search'
const sourceBody='<html><head><title>服务端测试文章</title></head><body><p>服务器备用时读取的完整正文。</p></body></html>'
const boardFallback=()=>({asOf:new Date().toISOString(),items:[
  {id:'server-hn',url:'https://example.test/server-hn',title:'服务端榜单',provider:'Hacker News',source:'Hacker News'}
]})
function searchResponse(raw,init,executor) {
  const address=new URL(raw)
  const headers=new Headers(init?.headers)
  if (address.hostname==='api.github.com') {
    assert.equal(headers.get('authorization'),'Bearer '+github)
    const repo={private:false,full_name:'desk/'+executor,description:'测试文档'}
    return json({items:address.pathname.endsWith('/code')?
      [{name:'SKILL.md',path:'SKILL.md',repository:repo,html_url:'https://github.com/desk/'+executor+'/blob/main/SKILL.md'}]:
      [{...repo,html_url:'https://github.com/desk/'+executor}]})
  }
  if (address.hostname==='dshpluginhub.dev') return json({items:[
    {id:'fixture',package:{name:'desk-'+executor,source:'npm'},name:'目录：'+executor,links:{detail:'https://example.test/dsh-'+executor}}
  ]})
  assert.equal(address.hostname,'api.tavily.com')
  assert.equal(init.method,'POST')
  assert.equal(headers.get('authorization'),'Bearer '+tavily)
  return json({results:[{url:'https://example.test/tavily-'+executor,title:executor+' 搜索结果',
    content:executor==='member'&&mode==='malformed' ? tavily+' '+github : '测试摘要'}]})
}

try {
  console.warn=(...args)=>{logs.push(args);originalWarn(...args)}
  demo=await startDemo(dir,0,{members:['成员','管理员'],pollHotspots:false,
    hotBoards:{resolver,fetchBoard:async key=>{serverBoards.push(key);return boardFallback()}},
    directionSearch:{resolver,request:async(raw,init)=>{serverSearch.push(new URL(raw).hostname);return searchResponse(raw,init,'server')}},
    hotCapture:{readSource:(pool,actor,url,options)=>readSource(pool,actor,url,{...options,resolver,
      fetchImpl:async raw=>{serverReads.push(String(raw));return new Response(sourceBody,{headers:{'content-type':'text/html'}})}})}
  })
  const {pool}=demo, member=makingApi(demo,'成员'), admin=makingApi(demo,'管理员')
  const setting='/settings/capability'
  await member.call('PUT',setting+'/tavilyToken',{version:0,token:tavily},403,'no-member-key')
  await admin.call('PUT',setting+'/tavilyToken',{version:0,token:tavily},200,'tavily-key')
  await admin.call('PUT',setting+'/githubToken',{version:0,token:github},200,'github-key')
  const settings=await member.call('GET',setting)
  assert.deepEqual(settings.tavilyToken,{configured:true})
  assert.equal(settings.tavilyConfigured,true)
  assert.deepEqual(settings.githubToken,{configured:true})
  const {rows:encrypted}=await pool.query("SELECT value->>'sealed' AS value FROM desk_team_settings WHERE key IN ('githubToken','tavilyToken')")
  assert.equal(encrypted.length,2)
  assert.ok(encrypted.every(row=>row.value.length>40 && !markers.some(marker=>row.value.includes(marker))))
  node=await startWorkNode({userId:'成员',teamId:'demo',sourceOnly:true,active:()=>true,runtime:{
    identity:async()=> '成员',generation:()=>1,
    async run(task,_session,signal) {
      memberTasks.push([task.kind,task.payload.source??task.payload.key??task.payload.url])
      if (task.kind==='fetch') {
        const url=task.payload.url
        return {text:'成员在本机读取的有效原文。',title:'成员原文',url:mode==='malformed'?'http://127.0.0.1/':url}
      }
      if (task.kind==='search') assert.equal(task.payload.credential,task.payload.source==='tavily'?tavily:
        task.payload.source==='dsh'?undefined:github)
      const packets=await collectSource(task.kind,task.payload,signal,async(raw,init)=>{
        const address=new URL(raw)
        if (task.kind==='search') return searchResponse(raw,init,'member')
        assert.equal(address.hostname,'hacker-news.firebaseio.com')
        if (address.pathname.endsWith('topstories.json')) return json([123,456])
        const id=Number(address.pathname.match(/(\d+)\.json$/)[1])
        return json({id,title:'成员榜单 '+id,time:1700000000,
          url:mode==='malformed'&&id===456?'http://127.0.0.1/page':'https://example.test/member-'+id})
      })
      return {packets,...(mode==='malformed'&&{model:tavily})}
    }
  },async request(path,init) {
    const response=await demo.app.inject({method:'POST',url:path,payload:init.body,
      headers:{...init.headers,authorization:'Bearer '+member.token}})
    return new Response(response.body,{status:response.statusCode})
  }})
  await node.ready()
  await pool.query("UPDATE desk_hot_boards SET next_fetch=CASE WHEN board_key='hn' THEN now()-interval '1 hour' ELSE now()+interval '1 day' END")
  const daily=await member.call('POST','/daily/run',{},202,'member-daily')
  const dailyBoard=await waitFor(async()=>{
    const status=(await admin.call('GET','/daily/status')).items.find(row=>row.kind==='boards')
    return status.status==='done'&&status
  },'每日榜单由成员宿主获取')
  assert.deepEqual(dailyBoard.detail.acquisitions.hn,{via:'member',memberId:'成员'})
  assert.deepEqual(await member.call('POST','/daily/run',{},202,'member-daily'),daily)
  assert.deepEqual(serverBoards,[])
  assert.deepEqual((await member.call('GET',board)).acquisition,{via:'member',memberId:'成员'})
  assert.equal(memberTasks.filter(([kind])=>kind==='board').length,1)
  await pool.query("SELECT acquisition FROM desk_hot_archive WHERE board_key='hn' AND item_id='123'").then(({rows:[row]})=>
    assert.deepEqual(row.acquisition,{via:'member',memberId:'成员',teamId:'demo'}))

  const first=await member.call('POST',board+'/refresh',{},200,'force-member')
  assert.deepEqual(first.acquisition,{via:'member',memberId:'成员'})
  assert.deepEqual(await member.call('POST',board+'/refresh',{},200,'force-member'),first)
  assert.equal(memberTasks.filter(([kind])=>kind==='board').length,2)
  mode='malformed'
  const bad=await member.call('POST',board+'/refresh',{},200,'force-malformed')
  assert.deepEqual(bad.acquisition,{via:'server'})
  assert.deepEqual(await member.call('POST',board+'/refresh',{},200,'force-malformed'),bad)
  const boardNow=await member.call('GET',board)
  assert.deepEqual(boardNow.items.map(row=>row.id),['server-hn'])
  assert.deepEqual(serverBoards,['hn'])
  await member.call('POST',board+'/refresh',{},429,'force-limit')
  const offline=await admin.call('POST',board+'/refresh',{},200,'force-offline')
  assert.deepEqual(offline.acquisition,{via:'server'})
  assert.deepEqual(serverBoards,['hn','hn'])

  const payload={scope:'personal',query:'工作台 联调'}
  mode='member'
  const [firstSearch,replaySearch]=await Promise.all([
    member.call('POST',search,payload,202,'source-search'),member.call('POST',search,payload,202,'source-search')])
  assert.deepEqual(firstSearch,replaySearch)
  const operation=await waitFor(async()=>{
    const result=await member.call('GET','/operations/'+firstSearch.operationId)
    return result.status!=='running'&&result
  },'成员完成多来源搜索')
  assert.equal(operation.status,'done',operation.problem)
  assert.equal(operation.result.acquisitions[0].sources.length,4)
  assert.ok(operation.result.acquisitions[0].sources.every(row=>row.via==='member'&&row.memberId==='成员'))
  assert.equal(memberTasks.filter(([kind])=>kind==='search').length,4)
  assert.deepEqual(serverSearch,[])
  assert.equal((await member.call('GET','/hotspots/directions?scope=personal')).items.some(item=>item.acquisition?.memberId==='成员'),true)
  mode='malformed'
  const badSearch=await member.run(search,payload,'malformed-search')
  assert.equal(badSearch.status,'done',badSearch.problem)
  assert.equal(badSearch.result.acquisitions[0].sources.find(row=>row.source==='Tavily').via,'server')
  assert.deepEqual(serverSearch,['api.tavily.com'])
  const offlineSearch=await admin.run(search,payload,'offline-search')
  assert.equal(offlineSearch.status,'done',offlineSearch.problem)
  assert.equal(offlineSearch.result.acquisitions[0].sources.every(row=>row.via==='server'),true)
  const {rows:used}=await pool.query("SELECT subject,kind,count FROM desk_usage WHERE kind IN ('search','tavily') ORDER BY kind,subject")
  assert.equal(used.find(row=>row.kind==='tavily').count,3)
  assert.deepEqual(used.filter(row=>row.kind==='search').map(row=>row.count).sort(),[1,2])

  mode='member'
  const capture={url:article,matchHotspot:true}
  const ideas=await Promise.all([
    member.call('POST','/ideas/from-web',capture,200,'source-page'),member.call('POST','/ideas/from-web',capture,200,'source-page')])
  assert.equal(ideas[0].id,ideas[1].id)
  assert.equal(ideas[0].data.source.readBy,'member')
  assert.equal(ideas[0].data.source.readByMemberId,'成员')
  assert.equal((await member.call('POST','/ideas/from-web',capture,200,'source-page')).id,ideas[0].id)
  assert.equal(memberTasks.filter(([kind])=>kind==='fetch').length,1)
  assert.deepEqual(serverReads,[])
  mode='malformed'
  const fallback=await member.call('POST','/ideas/from-web',{url:article+'-malformed'},200,'bad-web')
  assert.equal(fallback.data.source.readBy,'server')
  assert.ok(fallback.body.includes('服务器备用'))
  const offlinePage=await admin.call('POST','/ideas/from-web',{url:article+'-offline'},200,'offline-web')
  assert.equal(offlinePage.data.source.readBy,'server')
  assert.equal(serverReads.length,2)

  const {rows:[{count}]}=await pool.query('SELECT count(*)::int AS count FROM desk_model_calls')
  assert.equal(count,0)
  const observed=[settings,operation,badSearch,offlineSearch,logs]
  for (const table of ['desk_operations','desk_model_receipts','desk_ai_runs','desk_requests','desk_hot_direction_results','desk_hot_archive'])
    observed.push((await pool.query('SELECT * FROM '+table)).rows)
  for (const marker of markers) assert.equal(JSON.stringify(observed).includes(marker),false,'执行结果或日志含密钥')
  console.log('L10：榜单每日及手动、搜索、原文的成员优先、失败备用、执行记录、配额、重放和密钥清理通过')
} finally {
  console.warn=originalWarn
  node?.stop()
  await demo?.stop()
  await rm(dir,{recursive:true,force:true,maxRetries:3})
}
