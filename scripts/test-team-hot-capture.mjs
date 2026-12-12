import assert from 'node:assert/strict'
import { setTimeout as pause } from 'node:timers/promises'
import { demoVerifier } from '../service/auth.ts'
import { makeApp } from '../service/app.ts'
import { embeddedPool, migrate } from '../service/db.ts'
import { runTeamNativeAction } from '../src/team-native-actions.js'
import { startWorkNode } from '../src/work-model-node.js'
import { fullCard } from './material-fixtures.mjs'

const pool = await embeddedPool()
const auth = demoVerifier(['作者', '同事'], 'capture')
const token = person => auth.tokens.find(item => item.id === person).token
const prefix = '/v1/teams/capture'
let app, node
async function call(person, method, path, payload, expected = 200, key) {
  const response = await app.inject({ method, url: prefix + path, payload,
    headers: { authorization: 'Bearer ' + token(person), ...(key ? { 'idempotency-key': key } : {}) } })
  assert.equal(response.statusCode, expected, response.body)
  return response.json()
}
const writer = (method, path, body, status, key) => call('作者', method, path, body, status, key)
const capture = (ref, key, extra) => writer('POST', '/hotspots/capture', { ref, ...extra }, 200, key)
async function waitForState(read, expected) {
  let current
  for (let index = 0; index < 100; index++) {
    current = await read()
    if (current.status === expected) return current
    await pause(200)
  }
  assert.fail('期望 ' + expected + '，实际 ' + JSON.stringify(current))
}
const analysisBody = {
  summary: { text: '截图展示排版。', evidence: ['E2'] }, category: '作品案例',
  howToGet: [], highlights: [{ text: '封面有标题。', evidence: ['E3'] }],
  directionFit: [], notFitFor: [], suggestedMaterialKinds: [{ kind: 'file', evidence: ['E2'] }]
}
const source = {
  provider: '可信榜单', id: 'layout', url: 'https://example.test/layout',
  title: '可信标题', summary: '可信摘要', image: 'https://example.test/cover.png',
  publishedAt: '2026-11-01T00:00:00Z', repo: 'fixture/layout'
}
const evidence = user => JSON.parse(user.split('\n参数：')[0].slice('资料：'.length))
const reads = [], modelCalls = []
let failEnrichment = false
try {
  await migrate(pool)
  await pool.query("INSERT INTO teams(id,name) VALUES('capture','收藏验收')")
  await pool.query("INSERT INTO team_members(team_id,user_id,role) VALUES('capture','作者','admin'),('capture','同事','member')")
  const concurrent = { id:'concurrent', provider:'可信榜单', title:'并发来源', url:'https://example.test/race' }
  const privateHit = { id:'personal', provider:'本人方向', title:'私人方向命中', url:'https://example.test/personal' }
  await pool.query("UPDATE desk_hot_boards SET items=$1::jsonb,as_of=now() WHERE board_key='hn'",
    [JSON.stringify([source, concurrent])])
  await pool.query("INSERT INTO desk_hot_direction_results(team_id,owner_id,topic_id,source_key,item) VALUES " +
    "('capture','','shared','layout',$1::jsonb),('capture','作者','personal','personal',$2::jsonb)",
    [JSON.stringify(source), JSON.stringify(privateHit)])

  app = await makeApp(pool, auth.verify, { refreshHotspotsOnRead: false, hotCapture: {
    readSource: async (_pool, actor, url) => {
      reads.push([actor.id, url])
      return { text: '可信原文', readBy: 'member' }
    },
    readProject: async (_pool, _actor, item) => {
      assert.equal(item.repo, 'fixture/layout')
      return { license:'MIT', stars:12, updatedAt:'2026-11-19' }
    }
  } })
  node = await startWorkNode({
    teamId:'capture', userId:'作者', workspaceId:'w', sessionId:'s', active:() => true,
    runtime: {
      identity:async () => '作者', validSession:() => true, generation:() => 1,
      capabilities:async () => ({ text:true, model:'验收替身' }),
      async run(task) {
        const {system,user} = task.payload.prompts
        modelCalls.push({system,user})
        let result
        if (system.includes('{sentence}')) result = { sentence: system.includes('版本二') ? '版本二摘要' : '版本一摘要' }
        else if (system.includes('建议整理成哪几类素材')) result = analysisBody
        else if (system.includes('创作者原文提炼')) {
          await pool.query("UPDATE desk_import_posts SET body='采集重跑后的原文' WHERE id='style-sample'")
          result = {name:'失效风格',summary:'直接开头',samples:['这是一句原话。']}
        }
        else {
          assert.match(system,/3 至 5 条思路/)
          result = failEnrichment ? { summary:'无效结果' } : {
            summary:'模型摘要不应覆盖', outline:'第一步\n第二步\n第三步', tags:['排版']
          }
        }
        return { text:JSON.stringify(result), model:'验收替身' }
      }
    },
    request:(url, init) => app.inject({method:init.method,url,payload:init.body,
      headers:{...init.headers,authorization:'Bearer ' + token('作者')}})
      .then(response => new Response(response.body, {status:response.statusCode}))
  })
  await node.ready()

  const ref = { provider:source.provider, id:source.id, url:source.url }
  const started = await writer('POST', '/hotspots/analysis', {ref}, 202, 'analysis')
  const operation = await waitForState(() => writer('GET', '/operations/' + started.operationId), 'done')
  assert.equal(operation.result.basis,'原文已读')
  const [analysis] = (await pool.query('SELECT * FROM desk_hot_analyses')).rows
  assert.equal(analysis.idea_id,null)
  assert.ok(analysis.run_id)
  const [run] = (await pool.query('SELECT evidence,card_version FROM desk_ai_runs WHERE id=$1',[analysis.run_id])).rows
  assert.equal(run.card_version,1)
  assert.equal(run.evidence.find(item=>item.id==='E3').source.readBy,'member')
  assert.deepEqual(analysis.result.summary,analysisBody.summary)
  const sent = evidence(modelCalls[0].user)
  assert.deepEqual(sent.map(item => item.id),['E1','E2','E3','E4','E5','E6','E7'])
  assert.equal(sent[2].text,'可信原文\n{"license":"MIT","stars":12,"updatedAt":"2026-11-19"}')

  const initial = await capture(ref,'board',{title:'伪造标题', excerpt:'伪造原文'})
  const saved = initial.idea
  assert.equal(initial.alreadyCollected,false)
  assert.equal(initial.readBy,'member')
  assert.deepEqual([saved.title,saved.body],['可信标题','可信原文'])
  assert.deepEqual([saved.data.source.originalSummary,saved.data.source.url,saved.data.source.imageUrl,saved.data.source.publishedAt],
    [source.summary,source.url,source.image,source.publishedAt])
  assert.equal(saved.data.source.sourceKey,'可信榜单:layout')
  assert.equal((await capture(ref,'board-to-material')).idea.id,saved.id)
  const noteRoute = '/hotspots/idea-notes'
  const note = await writer('POST',noteRoute,{ref,draft:'第一条笔记'},200,'note-one')
  assert.equal(note.ideaId,saved.id)
  assert.deepEqual(await writer('POST',noteRoute,{ref,draft:'第一条笔记'},200,'note-one'),note)
  await writer('POST',noteRoute,{ref,draft:'第二条笔记'},200,'note-two')
  assert.equal((await capture({ url:source.url + '#direction' },'direction')).idea.id,saved.id)
  const native = await runTeamNativeAction({ action:'create_idea', input:{title:'聊天标题',body:'聊天正文',url:source.url},
    grant:{callId:'work-capture'}, request:(path, init) => app.inject({method:init.method,url:prefix+path,payload:init.body,
      headers:{...init.headers,authorization:'Bearer ' + token('作者')}})
      .then(response => new Response(response.body,{status:response.statusCode})) })
  assert.equal(native.id,saved.id)
  assert.equal((await pool.query("SELECT id FROM desk_records WHERE kind='idea' AND author_id='作者'")).rowCount,1)
  assert.deepEqual((await writer('GET','/ideas/'+saved.id+'/hot-notes')).items.map(row=>row.draft).sort(),['第一条笔记','第二条笔记'])
  assert.equal((await pool.query('SELECT idea_id FROM desk_hot_analyses WHERE id=$1',[analysis.id])).rows[0].idea_id,saved.id)
  assert.equal((await writer('GET','/ideas/'+saved.id+'/analyses')).items[0].runId,analysis.run_id)
  assert.equal((await writer('GET','/hotspots/analysis?url='+encodeURIComponent(source.url))).analysis.id,analysis.id)
  assert.equal((await call('同事','GET','/hotspots/analysis?url='+encodeURIComponent(source.url))).analysis,null)
  assert.deepEqual(reads,[['作者',source.url],['作者',source.url]])
  const copy = await call('同事','POST','/ideas/'+saved.id+'/copy',{})
  assert.notEqual(copy.id,saved.id)
  assert.equal(copy.body,'可信原文')
  assert.deepEqual((await call('同事','GET','/ideas/'+saved.id+'/hot-notes')).items,[])
  await call('同事','POST','/hotspots/capture',{ref:privateHit},404,'private-denied')
  assert.equal((await capture(privateHit,'private-owner')).idea.data.source.privateDiscovery,true)

  const parallel = await Promise.all([capture(concurrent,'race-1'),capture(concurrent,'race-2')])
  assert.equal(parallel[0].idea.id,parallel[1].idea.id)
  assert.deepEqual(parallel.map(row=>row.alreadyCollected).sort(),[false,true])
  assert.equal((await pool.query("SELECT id FROM desk_records WHERE title='并发来源'")).rowCount,1)
  await pool.query("DELETE FROM desk_hot_direction_results WHERE topic_id='shared'")
  await pool.query("UPDATE desk_hot_boards SET items='[]' WHERE board_key='hn'")
  assert.deepEqual(await capture(ref,'board',{title:'伪造标题',excerpt:'伪造原文'}),initial)
  await writer('POST','/hotspots/capture',{ref},409,'board')
  await writer('POST','/hotspots/capture',{ref},404,'expired')

  const chinese = { kind:'sentence', item:source }
  const first = await writer('POST','/hotspots/chinese',chinese)
  assert.deepEqual(await writer('POST','/hotspots/chinese',chinese),first)
  const v2 = await writer('POST','/task-cards/T13/versions',{instructions:'版本二',prohibitions:'仅用资料',reason:'换版验收'})
  await writer('POST','/task-cards/T13/activate',{version:v2.version,expectedRevision:1})
  const second = await writer('POST','/hotspots/chinese',chinese)
  assert.equal(second.result,'版本二摘要')
  assert.notEqual(second.digest, first.digest)
  assert.equal(modelCalls.filter(call=>call.system.includes('{sentence}')).length,2)

  const material = await writer('POST','/materials',fullCard('experience',{title:'材料',body:'写好结论。'}))
  await writer('POST','/records/'+material.id+'/enrichment',{version:material.version},422)
  assert.equal((await pool.query('SELECT id FROM generation_queue WHERE record_id=$1',[material.id])).rowCount,0)
  await pool.query("INSERT INTO generation_queue(id,team_id,owner_id,record_id,record_version,kind) " +
    "VALUES('legacy-enrich','capture','作者',$1,$2,'enrich')",[material.id,material.version])
  const legacy = await waitForState(() => writer('GET','/generations/legacy-enrich'),'done')
  assert.equal(legacy.detail,'素材与成品不再自动整理')
  assert.equal((await pool.query('SELECT id FROM desk_ai_runs WHERE subject_id=$1',[material.id])).rowCount,0)
  const readEnrichment = id => writer('GET','/records/'+id+'/enrichment')
  await waitForState(() => readEnrichment(saved.id),'done')
  const current = await writer('GET','/ideas/'+saved.id)
  const manual = await writer('PATCH','/ideas/'+saved.id,{version:current.version,title:saved.title,body:saved.body,
    data:{summary:'成员写的摘要'}})
  await writer('POST','/records/'+saved.id+'/enrichment',{version:manual.version})
  await waitForState(() => readEnrichment(saved.id),'done')
  const {rows:[organized]} = await pool.query('SELECT data FROM desk_records WHERE id=$1',[saved.id])
  assert.equal(organized.data.summary,'成员写的摘要')
  assert.equal(organized.data.outline,'第一步\n第二步\n第三步')
  assert.ok(modelCalls.some(call=>call.system.includes('3 至 5 条思路') &&
    evidence(call.user)[2].text==='可信标题\n可信摘要\n可信原文'))

  failEnrichment = true
  const unorganized = await writer('POST','/ideas',{title:'模型失败仍可用',body:'不能丢掉我的原话'})
  await waitForState(() => readEnrichment(unorganized.id),'failed')
  assert.equal((await pool.query('SELECT body FROM desk_records WHERE id=$1',[unorganized.id])).rows[0].body,'不能丢掉我的原话')
  assert.equal((await pool.query("SELECT 1 FROM desk_ai_runs WHERE card_id='T17' AND subject_id=$1 AND status='invalid'",
    [unorganized.id])).rowCount,1)
  await pool.query("INSERT INTO desk_import_posts(id,team_id,owner_id,platform,account_id,external_id,title,body,profile) " +
    "VALUES('style-sample','capture','作者','telegram','account','1','原始标题','这是一句原话。','{}')")
  const style = await writer('POST','/styles/extract',{postIds:['style-sample']},202,'style-changed')
  const changedStyle = await waitForState(() => writer('GET','/operations/'+style.operationId),'failed')
  assert.equal(changedStyle.problem,'内容已被修改，请重新运行')
  assert.equal((await pool.query("SELECT id FROM desk_records WHERE kind='style'")).rowCount,0)
  assert.equal(modelCalls.filter(call=>call.system.includes('创作者原文提炼')).length,1)
  console.log('热点到灵感：五入口、同事副本、方向隔离、笔记、重放、并发、T1 关联、T13 换版、T14 防过时写回及 T17 更新与降级通过。')
} finally {
  node?.stop()
  await app?.close()
  await pool.end()
}
