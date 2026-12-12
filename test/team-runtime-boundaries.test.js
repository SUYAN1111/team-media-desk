import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile,access } from 'node:fs/promises'
import { Readable } from 'node:stream'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { startWorkNode, workModelRuntime } from '../src/work-model-node.js'
import Fastify from 'fastify'
import { personalModel, registerPersonalModels } from '../service/personal-model.ts'
import * as files from '../service/files.ts'
import { embeddedPool,migrate } from '../service/db.ts'
import { bootstrapTeam } from '../service/bootstrap-team.ts'
import { tickCreation } from '../service/creation.ts'
import { makeApp } from '../service/app.ts'
import { fullCard } from '../scripts/material-fixtures.mjs'
import { workspaceRouter } from '../src/workspace.js'
import { observeWorkConsent } from '../src/team-work-identity.js'
import { join } from 'node:path'

test('首次聊天已表达的 Work 连接意图只可使用一次，切换后失效', async () => {
  const session = {}
  const account = { generation:1, user:async()=>({id:'test'}) }
  let receive
  const services = {
    profileContext:{dir:join(tmpdir(), randomUUID())},
    ipolloServices:{account},
    credentials:{readRecord:async()=>({payload:{url:'https://example.invalid'}})}
  }
  const ctx = {get:key=>services[key],on:(_,fn)=>{receive=fn}}
  const consent = observeWorkConsent(ctx)
  const router = workspaceRouter(ctx,consent,()=>({}),()=>({
    runTool:()=>consent.takeConsent(session),close(){}
  }),{})
  const ask = () => receive(session,{type:'user/message',data:{
    source:{kind:'user'},content:[{type:'text',text:'用当前 Work 账号连接社媒工作台'}]
  }})
  try {
    ask()
    assert.equal(await router.runTool({action:'connect_work'}),true)
    assert.equal(await router.runTool({action:'connect_work'}),false)
    ask()
    account.generation++
    assert.equal(await router.runTool({action:'connect_work'}),false)
  } finally { await router.close(); consent.close() }
})

const actor = { teamId: 'demo', id: 'writer' }

function modelDb(response) {
  let pending = 0
  return {
    get pending() { return pending },
    async query(sql) {
      if (sql.startsWith('SELECT caps')) return { rows: [{ caps: { text: true }, instance: 'node' }] }
      if (sql.startsWith('INSERT')) pending++
      if (sql.startsWith('DELETE')) pending--
      return { rows: [response] }
    }
  }
}

for (const [kind, status, code] of [
  ['timeout', 504, 'MODEL_TIMEOUT'], ['cancel', 499, 'MODEL_CANCELLED'],
  ['offline', 503, 'MODEL_OFFLINE'], ['invalid', 502, 'MODEL_INVALID_RESULT']
]) {
  test('D08/D14 ' + kind + ' returns a safe classified error and releases its call', async t => {
    const logs = []
    t.mock.method(console, 'warn', (...args) => logs.push(JSON.stringify(args)))
    const db = modelDb(kind === 'invalid' ? { online: true, result: { text: ' ' } } : { online: kind !== 'offline' })
    const model = await personalModel(db, actor)
    const controller = new AbortController()
    if (kind === 'cancel') setTimeout(() => controller.abort('secret-input'), 15)
    const signal = kind === 'timeout' ? AbortSignal.timeout(15) : controller.signal
    await assert.rejects(model.text({ user: 'secret-input' }, signal), error =>
      error.statusCode === status && error.code === code && !error.message.includes('secret-input'))
    assert.equal(db.pending, 0)
    assert.match(logs.join(' '), new RegExp(code))
    assert.match(logs.join(' '), /[\da-f]{8}-[\da-f-]{27}/)
    assert.doesNotMatch(logs.join(' '), /secret-input/)
  })
}

test('D08 material API classifies node failures, malformed replies and an offline node', async () => {
  const pool = await embeddedPool()
  let app
  try {
    await migrate(pool)
    await bootstrapTeam(pool, 'demo', 'writer', 'Demo', 'UTC')
    app = await makeApp(pool, async () => ({ id: 'writer', teamIds: ['demo'] }))
    const post = (path, payload) => app.inject({ method: 'POST', url: '/v1/teams/demo/' + path,
      headers: { authorization: 'Bearer test' }, payload })
    const material = (await post('materials', fullCard('prompt'))).json()
    const feedback = (await post('materials/' + material.id + '/feedback',
      {version:material.version,body:'按提示词试写了封面。'})).json()
    const organize = () => post('materials/' + material.id + '/organize-feedback', {
      version:material.version, feedbackIds:[feedback.id]
    })
    const offline = await organize()
    assert.equal(offline.statusCode, 503)
    assert.match(offline.json().error, /模型上线/)
    assert.equal(offline.json().code, 'MODEL_OFFLINE')
    const instance = randomUUID()
    const claim = () => post('personal-ai/claim', { instance, caps: { text: true } })
    await claim()
    for (const [reply, status, message, calls] of [
      [{error: 'MODEL_TIMEOUT'}, 504, /超时/, 1],
      [{error: 'MODEL_CANCELLED'}, 499, /已取消/, 1],
      [{result: {base64: 'wrong-kind'}}, 502, /结果无效/, 1],
      [{result: {text: 'malformed JSON'}}, 502, /结果无效/, 2]
    ]) {
      const pending = Promise.resolve(organize())
      for (let index = 0; index < calls; index++) {
        let task
        for (let attempt = 0; !task && attempt < 80; attempt++) {
          await delay(10)
          const response = await claim()
          assert.equal(response.statusCode, 200, response.body)
          task = response.json().task
        }
        assert.ok(task, 'node must claim the pending material request')
        const received = await post('personal-ai/result', { instance, id: task.id, lease: task.lease, ...reply })
        assert.equal(received.statusCode, 200, received.body)
      }
      const response = await pending
      assert.equal(response.statusCode, status, response.body)
      assert.match(response.json().error, message)
      assert.equal(response.json().code, reply.error || 'MODEL_INVALID_RESULT')
      assert.equal((await pool.query('SELECT id FROM desk_model_calls')).rowCount, 0)
    }
  } finally { await app?.close(); await pool.end() }
})

test('D14 Work logs the execution stage and sends only safe codes', async t => {
  const captured = []
  t.mock.method(console, 'warn', (...args) => captured.push(args))
  for (const [cause, code] of [
    [{ code: 'MODEL_CONFIG' }, 'MODEL_CONFIG'],
    [{ status: 429 }, 'MODEL_RATE_LIMIT'],
    [{ resultStatus: 429 }, 'MODEL_RATE_LIMIT'],
    [{ name: 'AbortError', cause: {name: 'TimeoutError'} }, 'MODEL_TIMEOUT']
  ]) {
    const id = randomUUID()
    const receipt = Promise.withResolvers()
    // Rate limits must survive the actual image-tool wrapper used by Work.
    const definition = {name:'image_generate', parameters:{properties:{prompt:{type:'string'}}},
      output:{schema:{properties:{paths:{type:'array'}}}}}
    const imageTools = {
      executable: () => definition,
      selectExecutor: () => ({describe: () => ({schemas:[definition]})}),
      execute: async ({calls}) => {
        if (cause.resultStatus) return {results:[{callId:calls[0].id,result:{
          isError:true, error:{message:'secret-credential',status:cause.resultStatus}
        }}]}
        throw Object.assign(Error('secret-credential'), cause)
      }
    }
    let claimed = false
    const node = await startWorkNode({
      userId: 'writer', active: () => true,
      runtime: { identity: async () => 'writer', validSession: () => true, generation: () => 1,
        capabilities: () => ({ text: true, image:true }), run: async (task, session, signal) => {
          if (task.kind === 'image') return workModelRuntime({get:() => imageTools}).run(task, session, signal)
          throw Object.assign(Error('secret-credential'), cause)
        } },
      request: async (path, options) => {
        if (path.endsWith('/result')) {
          receipt.resolve(JSON.parse(options.body))
          return Response.json({ok: true})
        }
        if (claimed) return Response.json({task: null})
        claimed = true
        return Response.json({task: {id, lease: randomUUID(), kind:code === 'MODEL_RATE_LIMIT' ? 'image' : 'text',
          payload: {prompt:'secret-prompt', prompts: {user: 'secret-prompt'}, images: ['secret-attachment']}}})
      }
    })
    try {
      node.wake()
      const result = await receipt.promise
      assert.equal(result.error, code)
      assert.doesNotMatch(JSON.stringify(result), /secret-/)
      assert.deepEqual(captured.at(-1)[1], { taskId: id, stage: 'execute', code })
    } finally { node.stop() }
  }
  assert.doesNotMatch(JSON.stringify(captured), /secret-/)
})

test('D14 background tick emits a safe diagnostic with Fastify request logging disabled', async t => {
  const pool = await embeddedPool()
  const app = Fastify({logger:false})
  const warnings = []
  t.mock.method(console, 'warn', (...args) => warnings.push(args))
  try {
    await migrate(pool)
    app.addHook('preHandler', async req => { req.actor = actor })
    registerPersonalModels(app, pool, async () => actor, async () => { throw Error('secret-credential') })
    const response = await app.inject({method:'POST', url:'/v1/teams/demo/personal-ai/claim',
      headers:{authorization:'Bearer secret-credential'}, payload:{instance:randomUUID(), caps:{text:true}}})
    assert.equal(response.statusCode, 200)
    for (let attempt = 0; !warnings.length && attempt < 50; attempt++) await delay(10)
    assert.equal(warnings.length, 1)
    const diagnostic = warnings[0][1]
    assert.deepEqual(Object.keys(diagnostic).sort(), ['code','stage','taskId'])
    assert.equal(diagnostic.stage, 'tick')
    assert.equal(diagnostic.code, 'TICK_FAILED')
    assert.match(diagnostic.taskId, /^[0-9a-f-]{36}$/)
    assert.doesNotMatch(JSON.stringify(warnings), /secret-/)
  } finally { await app.close(); await pool.end() }
})

test('D14 unknown provider error never leaks its message and emits diagnostic fields',async t=>{
  const logs=[]
  t.mock.method(console,'warn',(...args)=>logs.push(args))
  const db=modelDb({online:true,error:'secret-provider-detail'})
  await assert.rejects((await personalModel(db,actor)).text({},new AbortController().signal),e=>e.statusCode===502 && !e.message.includes('secret'))
  assert.match(JSON.stringify(logs),/MODEL_PROVIDER_ERROR/)
  assert.match(JSON.stringify(logs),/stage/)
  assert.ok(!JSON.stringify(logs).includes('secret'))
})
test('D13 metadata, permission and capability gate object reads; stream is bounded',async()=>{
  let opens=0, visible=true
  const row={name:'file',size:8000001,mime:'image/png'}
  const pool={query:async sql=>({rows:sql.includes('SELECT 1 FROM desk_files')?(visible?[{}]:[]):[row]})}
  const open=async()=>{opens++;return Readable.from([Buffer.alloc(4000001),Buffer.alloc(4000000)])}
  const read=(supported=true)=>files.readVisionImage(pool,'demo','writer','file',supported,open)
  await assert.rejects(read(),e=>e.statusCode===400)
  row.size=1
  assert.equal(await read(false),null)
  visible=false
  await assert.rejects(read(),e=>e.statusCode===403)
  visible=true
  row.mime='video/mp4'
  await assert.rejects(read(),e=>e.statusCode===400)
  assert.equal(opens,0)
  row.mime='image/png'
  await assert.rejects(read(),e=>e.statusCode===400)
  assert.equal(opens,1)
})
test('D13 an old redraw job is retired without opening its reference object or invoking the model', async () => {
  const pool = await embeddedPool()
  const previous = process.env.TEAM_LOCAL_FILES
  process.env.TEAM_LOCAL_FILES = tmpdir()
  try {
    await migrate(pool)
    await bootstrapTeam(pool, 'demo', 'writer', 'Demo', 'UTC')
    // Only metadata exists. Opening this key would fail before a new draft version could be saved.
    await pool.query(`INSERT INTO desk_files(id,team_id,owner_id,name,mime,size,object_key,state)
      VALUES('ref','demo','writer','ref.png','image/png',1,$1,'ready')`, [randomUUID()])
    await pool.query(`INSERT INTO desk_records(team_id,id,kind,author_id,title,subtype,data)
      VALUES('demo','material','material','writer','Reference','image','{}'),
      ('demo','draft','draft','writer','Draft','article',$1)`, [JSON.stringify({
      materials: [{id:'material',version:1,usage:'image-reference'}],
      production: {plan:{}, assets:[{target:'cover'}]}
    })])
    await pool.query(`INSERT INTO desk_versions VALUES ('demo','material',1,$1)`,
      [JSON.stringify({data:{attachments:[{id:'ref'}]}})])
    await pool.query(`INSERT INTO generation_queue(id,team_id,owner_id,record_id,record_version,kind,options)
      VALUES('redraw','demo','writer','draft',1,'redraw',$1)`, [JSON.stringify({target:'cover'})])
    let calls = 0
    const model = {capabilities:{image:true}, image:async () => { calls++; throw Error('unexpected draw') }}
    assert.equal(await tickCreation(pool, undefined, {actor, model}), true)
    const job = (await pool.query("SELECT status,detail FROM generation_queue WHERE id='redraw'")).rows[0]
    assert.equal(job.status, 'failed', job.detail)
    assert.match(job.detail,/旧生成任务已停用/)
    const draft = (await pool.query("SELECT version,data FROM desk_records WHERE id='draft'")).rows[0]
    assert.equal(draft.version, 1)
    assert.deepEqual(draft.data.production.assets,[{target:'cover'}])
    assert.equal(calls, 0)
  } finally {
    if (previous === undefined) delete process.env.TEAM_LOCAL_FILES
    else process.env.TEAM_LOCAL_FILES = previous
    await pool.end()
  }
})
const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url)))
for (const [name, command] of Object.entries(manifest.scripts)) {
  const entries = [...command.matchAll(/scripts\/[\w-]+\.(?:mjs|py)/g)]
  if (!entries.length) continue
  test('script entry exists: ' + name, async () => {
    for (const [file] of entries) await access(new URL('../' + file, import.meta.url))
  })
}
test('Q2 incomplete legacy material gives its collector a distinct message',async()=>{
  const pool=await embeddedPool()
  let app
  try{
    await migrate(pool)
    await bootstrapTeam(pool,'demo','author','Demo','UTC')
    app=await makeApp(pool,async id=>({id,teamIds:['demo']}))
    await pool.query("INSERT INTO desk_records(team_id,id,kind,author_id,title,subtype) VALUES('demo','old','material','author','Old prompt','prompt')")
    const post=(id,path,payload)=>app.inject({method:'POST',url:'/v1/teams/demo/'+path,headers:{authorization:'Bearer '+id},payload})
    const rejected=await post('reader','materials/old/copy',{})
    assert.equal(rejected.statusCode,422)
    assert.match(rejected.json().error,/提醒作者补全/)
    assert.equal((await pool.query("SELECT id FROM desk_records WHERE author_id='reader'")).rowCount,0)
    const author=await post('author','materials',fullCard('prompt',{ title:'New',body:'' }))
    assert.equal(author.statusCode, 422)
    assert.deepEqual(author.json(),{field:'body',message:'请贴上可复制的提示词正文'})
    const edited = await app.inject({method:'PATCH', url:'/v1/teams/demo/materials/old',
      headers:{authorization:'Bearer author'}, payload:{version:1, materialTemplate:true, body:''}})
    assert.equal(edited.statusCode,200,edited.body)
    assert.equal(edited.json().version,2)
    const complete = (await post('author','materials',fullCard('prompt'))).json()
    const broken = await app.inject({method:'PATCH', url:'/v1/teams/demo/materials/'+complete.id,
      headers:{authorization:'Bearer author'}, payload:{version:complete.version,body:''}})
    assert.equal(broken.statusCode,422)
    assert.equal(broken.json().field,'body')
  }finally{await app?.close();await pool.end()}
})

test('500 diagnostics keep safe causes private to the server', async t => {
  const app = await makeApp({}, async () => ({}))
  const logs = []
  t.mock.method(console, 'error', (...args) => logs.push(args))
  const cases = [
    [Object.assign(Error('secret-message'), {code:'23505'}), '23505'],
    [new TypeError('secret-prompt'), 'TypeError'],
    [Object.assign(Error('secret-content'), {code:'secret-token',name:'secret-name'}), 'REQUEST_FAILED']
  ]
  for (const [index, [cause]] of cases.entries())
    app.get('/fault-' + index, {config:{public:true}}, async () => { throw cause })
  try {
    for (const [index, [,expected]] of cases.entries()) {
      const res = await app.inject('/fault-' + index)
      assert.equal(res.statusCode, 500)
      assert.deepEqual(res.json(), {error:'服务处理失败'})
      assert.equal(logs.at(-1)[1].code, expected)
      assert.doesNotMatch(JSON.stringify(logs), /secret-/)
    }
  } finally { await app.close() }
})

test('D17 · 决策 B2：热点证据来自服务端，并保留成员笔记', async () => {
  const pool = await embeddedPool()
  let app
  let reads = 0
  try {
    await migrate(pool)
    await bootstrapTeam(pool, 'demo', 'writer', 'Demo', 'UTC')
    const url = 'https://source.example.test/article'
    const trusted = { id: 'one', provider: 'Fixture', title: '可信标题', url, summary: '可信摘要' }
    await pool.query("UPDATE desk_hot_boards SET items=$1,as_of=now() WHERE board_key='hn'", [JSON.stringify([trusted])])
    app = await makeApp(pool, async id => ({ id, teamIds: ['demo'] }), {
      refreshHotspotsOnRead: false, hotCapture: {
        async readSource(_pool, _actor, requested) {
          assert.equal(requested, url)
          reads++
          return { text: '由服务端读取的一段完整摘录。', url, readBy: 'server' }
        }
      }
    })
    const send = (path, payload, key) => app.inject({
      method: 'POST', url: '/v1/teams/demo' + path, payload,
      headers: { authorization: 'Bearer writer', 'idempotency-key': key }
    })
    const forged = await send('/ideas', { title: '伪造标题', source: { type: 'hot', url } }, 'forged')
    assert.equal(forged.statusCode, 400, forged.body)
    const capture = { ref: { id: 'one', provider: 'Fixture', url }, title: '伪造标题',
      excerpt: '伪造原文', readBy: 'member', note: '保留这条笔记。' }
    const response = await send('/hotspots/capture', capture, 'capture')
    assert.equal(response.statusCode, 200, response.body)
    const { idea, noteId } = response.json()
    const { rows: [saved] } = await pool.query('SELECT title,body,data FROM desk_records WHERE id=$1', [idea.id])
    assert.equal(saved.title, trusted.title)
    assert.equal(saved.body, '由服务端读取的一段完整摘录。')
    assert.equal(saved.data.source.readBy, 'server')
    assert.ok(Number.isFinite(Date.parse(saved.data.source.fetchedAt)))
    assert.doesNotMatch(JSON.stringify(saved), /伪造/)
    assert.deepEqual((await pool.query('SELECT draft FROM desk_hot_idea_notes WHERE id=$1', [noteId])).rows,
      [{ draft: '保留这条笔记。' }])
    assert.deepEqual((await send('/hotspots/capture', capture, 'capture')).json(), response.json())
    assert.equal(reads, 1)
  } finally {
    await app?.close()
    await pool.end()
  }
})
