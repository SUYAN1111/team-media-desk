import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { randomUUID } from 'node:crypto'
import { startDemo } from '../service/demo.ts'
import { seal } from '../service/jobs-platform.ts'
import { defaultResponse, makingApi, taskInput, waitFor } from './team-making-fixture.mjs'
import { personalModel } from '../service/personal-model.ts'
import { readSource } from '../service/source-reader.ts'
import { collectSource } from '../service/work-source-tasks.ts'

const root=await mkdtemp(join(tmpdir(),'desk-idle-'))
const member='测试成员甲', admin='管理员', received=[]
const current=()=>member
const sample='企微代排灵感'
const sourceTasks=[]
const resolver=async()=>[{address:'8.8.8.8',family:4}]
const form={corpId:'fixture-corp',docId:'document',sheetId:'sheet',title:'标题',body:'灵感'}
let demo
try {
  demo=await startDemo(root,0,{
    gateway:{workspaces:()=>[{id:'workspace'}],
    nativeAuth:{actor:async()=>({id:member,current:()=>true}),save:async()=>{}},
    personalRuntime:{
      identity:async()=>current(), generation:()=>1, validSession:()=>true,
      capabilities:async()=>({text:true,fetch:true,sources:true}),
      async run(task,_session,signal) {
        if (task.kind==='fetch') {
          sourceTasks.push('fetch')
          return {url:task.payload.url,title:'本机原文',text:'这是 Work 节点抓取的公开网页正文。'}
        }
        if (task.kind==='board') {
          sourceTasks.push(task.payload.key)
          const packets=await collectSource(task.kind,task.payload,signal,async raw=>
            Response.json(String(raw).endsWith('topstories.json')?[42]:{
              id:42,title:'Work 节点榜单',time:1700000000,url:'https://example.test/board'
            }))
          return {packets}
        }
        const input=taskInput(task)
        received.push(input.system)
        return {text:JSON.stringify(defaultResponse(task,input)),model:'idle-qa'}
      }
    }},
    hotCapture:{readSource:(pool,actor,url,options)=>readSource(pool,actor,url,{...options,resolver})},
    hotBoards:{resolver,fetchBoard:async()=>assert.fail('成员节点在线时不应走服务器备用')},
    wecomForms:{
      verifyActor:async actor=>assert.equal(actor.id,member),
      source:()=>({list:async()=>({records:[{id:'one',userid:'wecom-owned',title:sample,body:'原始文字',attachments:[]}]})})
    }
  })
  const {pool,origin}=demo, owner=makingApi(demo,member), administrator=makingApi(demo,admin)
  const stats={claims:0}
  demo.app.server.prependListener('request',req=>{
    if (req.url.endsWith('/personal-ai/claim')&&req.headers.authorization==='Bearer '+owner.token) stats.claims++
  })
  async function post(path,body,cookie) {
    return fetch(origin+'/team-media-desk'+path,{method:'POST',
      headers:{origin,'Content-Type':'application/json',...(cookie&&{cookie}),...{'idempotency-key':randomUUID()}},
      body:JSON.stringify(body)})
  }

  const connected=await post('/connect',{token:owner.token})
  assert.equal(connected.status,200)
  const cookie=connected.headers.get('set-cookie').split(';')[0]
  const model=await post('/personal-ai/connect',{workspaceId:'workspace',sessionId:'session',teamId:'demo'},cookie)
  assert.equal(model.status,200)
  assert.equal((await model.json()).text,true)
  assert.equal(stats.claims,0,'连接只配置节点')
  await pool.query("INSERT INTO desk_wecom_forms(team_id,enabled,config,secret,revision,next_sync) VALUES('demo',true,$1,$2,'fixture',now()+interval '1 day')",
    [JSON.stringify(form),seal({secret:'loopback-only'})])
  await pool.query("INSERT INTO desk_wecom_form_members(team_id,corp_id,userid,member_id) VALUES('demo','fixture-corp','wecom-owned',$1)",[member])
  await administrator.call('POST','/wecom-form/sync',{scope:'team'})
  const queued=async()=>(await pool.query("SELECT q.id,q.status,q.detail,q.lease_until,r.data FROM generation_queue q JOIN desk_records r "+
    'ON r.id=q.record_id AND r.team_id=q.team_id WHERE q.owner_id=$1 AND r.title=$2',[member,sample])).rows[0]
  const saved=await queued()
  assert.equal(saved?.status,'queued')
  assert.equal(saved.lease_until,null)
  // This durable queue has no waiting deadline. Give the row an old timestamp to prove it stays eligible.
  await pool.query("UPDATE generation_queue SET created_at=now()-interval '2 hours' WHERE id=$1",[saved.id])
  await delay(2450)
  assert.equal(stats.claims,0,'管理员同步未唤醒收到 T17 的成员')
  assert.equal((await queued()).status,'queued')
  assert.equal((await queued()).detail,null)
  const timerRead=await fetch(origin+'/team-media-desk/api/v1/teams/demo/members',
    {headers:{cookie,'x-desk-refresh':'timer'}})
  assert.equal(timerRead.status,200)
  assert.equal(stats.claims,0,'页面轮询不唤醒休眠节点')
  // First genuine request races the registration. T17 and T3 must both run.
  const request=await post('/api/v1/teams/demo/makings/need',{brief:'写一篇短说明'},cookie)
  assert.equal(request.status,202)
  const {operationId}=await request.json()
  const operation=await waitFor(async()=>{
    const outcome=await owner.call('GET','/operations/'+operationId)
    return outcome.status!=='running' && outcome
  },'休眠后首次 T3')
  assert.equal(operation.status,'done',operation.problem)
  assert.equal(operation.result.format,'copy')
  await waitFor(async()=>(await queued()).status==='done','已代排的 T17')
  assert.ok(stats.claims>0)
  assert.equal(received.filter(system=>system.includes('{format,alternatives[],known:')).length,1)
  assert.equal(received.length,2)
  assert.equal((await queued()).data.summary,'测试摘要')

  const started=Date.now()
  const offline={id:'测试成员乙',teamId:'demo'}
  await assert.rejects(personalModel(pool,offline),error=>error.code==='MODEL_OFFLINE')
  assert.ok(Date.now()-started>=7900,'真正离线也有短等待窗口')
  const read=await post('/api/v1/teams/demo/ideas/from-web',{url:'https://example.test/wake-read'},cookie)
  assert.equal(read.status,200)
  assert.equal((await read.json()).data.source.readByMemberId,member)
  const refreshed=await post('/api/v1/teams/demo/hotspots/boards/hn/refresh',{},cookie)
  assert.equal(refreshed.status,200)
  assert.deepEqual((await refreshed.json()).acquisition,{via:'member',memberId:member})
  assert.deepEqual(sourceTasks,['fetch','hn'])
  console.log('L12：管理员代排 T17 不唤醒成员；本人 T3 唤醒并处理等待两小时的 T17；原文和榜单仍优先 Work；离线按原规则报错。')
} finally {
  await demo?.stop()
  await rm(root,{recursive:true,force:true,maxRetries:3})
}
