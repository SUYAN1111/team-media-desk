import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { makeApp } from '../service/app.ts'
import { bootstrapTeam } from '../service/bootstrap-team.ts'
import { embeddedPool, migrate } from '../service/db.ts'
import { writeZip } from '../service/making-zip.ts'
import { readSkillAtCommit } from '../service/material-evidence.ts'
import { writeCoreVersion } from '../service/core.ts'
import { readZipEntries } from '../service/zip-read.ts'
import { imageSpecs, mp4Specs, pdfSpecs, pptxSpecs, promptVariables } from '../src/file-specs.js'
import { startWorkNode } from '../src/work-model-node.js'
import { fullCard } from './material-fixtures.mjs'

const root = '/v1/teams/demo'
const directory = await mkdtemp(join(tmpdir(),'desk-material-assist-'))
const previous = process.env.TEAM_LOCAL_FILES
process.env.TEAM_LOCAL_FILES = directory
const pool = await embeddedPool()
const calls = []
let app, node, key = 0
let invalid = false
let categories = ['experience','skill','prompt']
async function call(method,path,payload,status=200,person='author') {
  const result = await app.inject({method,url:root+path,payload,headers:{
    authorization:'Bearer '+person,'idempotency-key':'material-ai-'+ ++key,
    ...(Buffer.isBuffer(payload) && {'content-type':'application/octet-stream'})
  }})
  assert.equal(result.statusCode,status,result.body)
  return result.json()
}
const receipt = (path,input) => call('POST',path,input,202)
async function terminal(operationId,path='/operations/') {
  for (let i=0;i<100;i++) {
    const state = await call('GET',path+operationId)
    if (['done','failed','cancelled'].includes(state.status)) return state
    await pause(200)
  }
  assert.fail('操作仍未结束 '+operationId)
}
const draft = (kind, overrides) => call('POST','/materials/drafts',fullCard(kind,overrides))
const candidate = (value,evidence='E1') => ({status:'ai',value,evidence})
const skillBody = '---\nname: check\ndescription: 检查排版\n---\n\n按步骤检查封面。\n'
const skillLink = 'https://github.com/example/tool/tree/main/skills/check'
const sha = 'a'.repeat(40)
const skillCalls = [], textCalls = []
const layoutName = 'ppt/slideLayouts/slideLayout1.xml'
const layout = Buffer.from('<p:sldLayout><p:cSld name="封面 &amp; 结论"><p:ph type="title" idx="1"/></p:cSld></p:sldLayout>')
const pptx = writeZip([{name:layoutName,bytes:layout}])
const selectLayout = name => name === layoutName
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jmZ0AAAAASUVORK5CYII=','base64')
try {
  await migrate(pool)
  await bootstrapTeam(pool,'demo','author','素材 AI 验收','UTC')
  app = await makeApp(pool, async id=>({id,teamIds:['demo']}), { materialAi:{
    read:async (_pool,_actor,url)=>({url,text:'服务端读取的可信页面',readBy:'server'}),
    skill:(db,actor,url,signal)=>readSkillAtCommit(db,actor,url,signal,{
      github:async address=>{
        skillCalls.push(address)
        return Response.json(address.endsWith('/commits/test-branch')?{sha}:{default_branch:'test-branch'})
      },
      readText:async address=>{
        textCalls.push(address)
        if (address.endsWith('/SKILL.md') && !address.includes('/skills/')) throw new Error('没在根目录')
        return {text:skillBody,truncated:false,url:address}
      }
    })
  } })
  node = await startWorkNode({
    teamId:'demo',userId:'author',workspaceId:'w',sessionId:'s',active:()=>true,
    runtime:{
      identity:async()=> 'author',validSession:()=>true,generation:()=>1,
      capabilities:async()=>({text:true,vision:false,maxOutput:8000,model:'素材验收替身'}),
      async run(task) {
        const {system,user,limits} = task.payload.prompts
        const [literal,raw] = user.split('\n参数：')
        const evidence = JSON.parse(literal.slice('资料：'.length))
        const parameters = JSON.parse(raw.split('\n')[0])
        let result
        if (system.includes('{items:[{id,role,reason}]}')) {
          calls.push({card:'recommendation',candidates:JSON.parse(evidence[1].text)})
          result={items:[]}
        } else if (system.includes('kinds 阶段') && system.includes('{candidates:[{kind,evidence}]}')) {
          calls.push({card:'T2-kinds',evidence,limits})
          result = {candidates:categories.map(kind=>({kind,evidence:['E1']}))}
        } else if (system.includes('kinds 阶段')) {
          calls.push({card:'T2-fields',evidence,limits,parameters})
          result = invalid ? {candidates:[{kind:'工具之外',fields:{}}]} : {candidates:parameters.kinds.map((kind,index)=>({
            kind, fields: {title:candidate('草拟 '+kind+' '+index),summary:candidate('依据灵感'),
              untested:candidate(false),materialUrl:candidate('https://example.org/invented'),
              'fields.callable':candidate('work'),sceneNote:candidate('引用未知证据','E99')}
          }))}
        } else if (system.includes('只填空着的格子')) {
          calls.push({card:'T2b',evidence,limits,parameters})
          result = { fields: {summary:candidate('模型不应覆盖成员填好的摘要'),
            'fields.runtime':candidate('需要终端和文件。','E4'),
            'fields.structure':candidate('封面页有标题占位符。','E2'),
            'fields.callable':candidate('work'),'fields.skillBody':candidate('改写的全文','E4'),
            untested:candidate(false)} }
        } else if (system.includes('署名心得')) {
          calls.push({card:'T2b-feedback',evidence,limits})
          result = {trial:'用三条短文测试说明后核对结果。'}
        } else {
          result = {summary:'灵感待整理',outline:'关注主题\n核对资料\n写出结论',tags:['验收']}
        }
        return {text:JSON.stringify(result),model:'素材验收替身'}
      }
    },
    request:(path,init)=>app.inject({method:init.method,url:path,payload:init.body,headers:{...init.headers,authorization:'Bearer author'}})
      .then(res=>new Response(res.body,{status:res.statusCode}))
  })
  await node.ready()

  const note = await call('POST','/ideas',{title:'候选来源',body:'可以先核对封面标题，把标题写成一句结论。'})
  assert.equal((await terminal(note.id+'/enrichment','/records/')).status,'done')
  const offer = () => receipt('/ideas/'+note.id+'/material-suggestions',{version:note.version})
  const first = await terminal((await offer()).operationId)
  assert.equal(first.status,'done',JSON.stringify(first))
  assert.equal(first.result.drafts.length,3)
  assert.equal(first.result.drafts.every(row=>row.state==='draft' && row.data.untested===true &&
    row.data.materialUrl===undefined && row.data.card.fields.callable===undefined && row.data.card.sceneNote===undefined),true)
  assert.deepEqual(first.result.drafts.map(row=>row.data.card.pending),Array(3).fill(['title','summary']))
  assert.deepEqual(calls.filter(call=>call.card.startsWith('T2-')).map(call=>[call.card,call.limits.maxTokens]),
    [['T2-kinds',4000],['T2-fields',8000],['T2-fields',8000],['T2-fields',8000]])
  const facts = (await pool.query('SELECT draft_id,idea_id,run_id,published_at FROM desk_candidate_facts ORDER BY draft_id')).rows
  assert.equal(facts.length,3)
  assert.ok(facts.every(row=>row.idea_id===note.id && row.published_at===null))
  assert.deepEqual(new Set(facts.map(row=>row.run_id)),new Set(first.result.drafts.map(row=>row.data.card.aiRunId)))
  const accepted = first.result.drafts.find(row=>row.kind==='experience')
  const ready = await call('PATCH','/materials/'+accepted.id,{
    version:accepted.version,body:'每页结论用一句话。',data:fullCard('experience').data
  })
  const released = await call('POST','/materials/'+ready.id+'/publish',{version:ready.version})
  const fact = (await pool.query('SELECT published_at FROM desk_candidate_facts WHERE draft_id=$1',[accepted.id])).rows[0]
  assert.equal(fact.published_at.toISOString(),new Date(released.firstPublishedAt).toISOString())
  invalid = true
  assert.equal((await terminal((await offer()).operationId)).status,'failed')
  assert.equal((await pool.query('SELECT draft_id FROM desk_candidate_facts')).rowCount,3)
  invalid = false
  categories = ['experience','skill','prompt','workflow']
  const split = await terminal((await offer()).operationId)
  assert.equal(split.result.drafts.length,4)
  assert.deepEqual(calls.filter(call=>call.card==='T2-fields').slice(-4).map(call=>call.parameters.kinds.length),[1,1,1,1])

  const sample = await draft('skill',{data:{materialUrl:skillLink,summary:'成员确认的原始用途',
    card:{fields:{runtime:'',callable:''}}}})
  const skillOp = await terminal((await receipt('/materials/'+sample.id+'/assist',{version:sample.version})).operationId)
  assert.equal(skillOp.result.fields.summary,undefined)
  assert.equal(skillOp.result.fields['fields.callable'],undefined)
  assert.equal(skillOp.result.fields['fields.runtime'],'需要终端和文件。')
  assert.equal(skillOp.result.fields['fields.skillBody'],skillBody)
  assert.deepEqual(skillCalls,['https://api.github.com/repos/example/tool','https://api.github.com/repos/example/tool/commits/test-branch'])
  assert.deepEqual(textCalls,['https://raw.githubusercontent.com/example/tool/'+sha+'/SKILL.md',
    'https://raw.githubusercontent.com/example/tool/'+sha+'/skills/check/SKILL.md'])
  assert.equal(skillOp.result.readBy,'server')
  const savedSkill = await call('PATCH','/materials/'+sample.id,{version:sample.version,assistIds:[skillOp.result.assistId],
    data:{card:{pending:['fields.skillBody'],fields:{skillBody,callable:'work'}}}})
  assert.deepEqual(savedSkill.data.card.fields.skillSource,{url:textCalls[1],sha})
  const forged = await call('PATCH','/materials/'+sample.id,{version:savedSkill.version,
    data:{card:{fields:{skillSource:{sha:'different'}}}}},400)
  assert.match(forged.error,/服务端/)

  const file = await call('POST','/files?name=layout.pptx',pptx)
  const template = await draft('template',{data:{attachments:[file],materialUrl:'',card:{fields:{structure:''}}}})
  const templateOp = await terminal((await receipt('/materials/'+template.id+'/assist',{version:template.version,
    field:'fields.structure'})).operationId)
  assert.deepEqual(templateOp.result.fields,{'fields.structure':'封面页有标题占位符。'})
  const expected = {status:'known',layouts:[{name:'封面 & 结论',placeholders:[{type:'title',index:'1'}]}]}
  assert.deepEqual(templateOp.result.fileSpecs[0].layouts,expected.layouts)
  assert.deepEqual(pptxSpecs(readZipEntries(pptx,selectLayout)),expected)
  const damaged = Buffer.from(pptx)
  damaged[30+Buffer.byteLength(layoutName)] ^= 1
  assert.deepEqual(pptxSpecs(readZipEntries(damaged,selectLayout)),{status:'unknown'})
  const oversized = writeZip([{name:layoutName,bytes:Buffer.alloc(5*1024*1024+1)}])
  assert.deepEqual(pptxSpecs(readZipEntries(oversized,selectLayout)),{status:'unknown'})
  const extra = writeZip(Array.from({length:2001},(_,i)=>({name:'entry-'+i,bytes:Buffer.alloc(0)})))
  assert.deepEqual(pptxSpecs(readZipEntries(extra,selectLayout)),{status:'unknown'})
  assert.deepEqual(imageSpecs(png),{status:'known',width:1,height:1})
  const jpeg = Buffer.from([0xff,0xd8,0xff,0xc0,0,8,8,0,12,0,32,3])
  assert.deepEqual(imageSpecs(jpeg),{status:'known',width:32,height:12})
  const gif = Buffer.from([71,73,70,56,57,97, 20,0, 50,0])
  assert.deepEqual(imageSpecs(gif),{status:'known',width:20,height:50})
  const webp = Buffer.alloc(30)
  webp.write('RIFF',0); webp.write('WEBP',8); webp.write('VP8X',12)
  webp.writeUIntLE(79,24,3); webp.writeUIntLE(119,27,3)
  assert.deepEqual(imageSpecs(webp),{status:'known',width:80,height:120})
  assert.deepEqual(pdfSpecs(Buffer.from('%PDF-1.4\n1 0 obj << /Type /Page >> endobj\n2 0 obj << /Type /Page >> endobj\n%%EOF')),
    {status:'known',pages:2})
  const ftyp = Buffer.alloc(8); ftyp.writeUInt32BE(8); ftyp.write('ftyp',4)
  const moov = Buffer.alloc(8); moov.writeUInt32BE(36); moov.write('moov',4)
  const mvhd = Buffer.alloc(28); mvhd.writeUInt32BE(28); mvhd.write('mvhd',4); mvhd.writeUInt32BE(1000,20); mvhd.writeUInt32BE(2500,24)
  assert.deepEqual(mp4Specs(Buffer.concat([ftyp,moov,mvhd])),{status:'known',seconds:2.5})
  assert.deepEqual(promptVariables('先写 {{主题}}，再补 {证据}，最后重读 {{主题}}。'),['主题','证据'])

  const fb = await call('POST','/materials/'+released.id+'/feedback',
    {version:released.version,body:'只有作者和我可见的实际心得',restricted:true},200,'reader')
  assert.deepEqual((await call('GET','/materials/'+released.id+'/feedback',undefined,200,'bystander')).items,[])
  const organized = await call('POST','/materials/'+released.id+'/organize-feedback',
    {version:released.version,feedbackIds:[fb.id]})
  assert.deepEqual(organized,{trial:'用三条短文测试说明后核对结果。'})
  assert.match(calls.find(call=>call.card==='T2b-feedback').evidence[1].text,/实际心得/)
  assert.ok((await pool.query("SELECT card_id FROM desk_ai_runs WHERE card_id='T2b-feedback' AND status='ok'")).rowCount)
  const { rows:[legacy] } = await pool.query(
    "INSERT INTO desk_records(team_id,id,kind,subtype,author_id,title,body) " +
    "VALUES('demo','incomplete','material','experience','author','旧素材供手选','还可以参考。') RETURNING *")
  await writeCoreVersion(pool,legacy)
  assert.equal((await call('GET','/materials/incomplete',undefined,200,'reader')).state,'incomplete')
  const handPicked = await call('POST','/makings',{title:'手选旧材料',brief:'参考旧经验。',format:'slides',
    materials:[{id:legacy.id,version:1,usage:'reference'}]},200,'reader')
  assert.equal(handPicked.artifact.data.materials[0].id,legacy.id)
  const work=await call('POST','/makings',{title:'素材推荐验收',brief:'想用一条经验写标题。',format:'slides'})
  const recommendation=await receipt('/makings/'+work.id+'/recommend',{version:work.version})
  const finished=await terminal(recommendation.operationId)
  assert.equal(finished.status,'done',finished.problem)
  const recommended = calls.find(call=>call.card==='recommendation').candidates
  assert.ok(recommended.some(row=>row.id===released.id))
  assert.ok(!recommended.some(row=>row.id===legacy.id || row.id===sample.id))
  console.log('素材 AI：T2 两档分批及候选事实、T2b 只补空格与全文来源、PPTX 与受限心得验收通过。')
} finally {
  node?.stop()
  await app?.close()
  await pool.end()
  if (previous===undefined) delete process.env.TEAM_LOCAL_FILES
  else process.env.TEAM_LOCAL_FILES=previous
  await rm(directory,{recursive:true,force:true})
}
