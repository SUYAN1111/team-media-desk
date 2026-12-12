import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startDemo } from '../service/demo.ts'
import { writeZip } from '../service/making-zip.ts'
import { readZipEntries } from '../service/zip-read.ts'
import { fullCard } from './material-fixtures.mjs'
import { fakeMakingNode, imagePlan, makingApi, png, shot, slide, waitFor } from './team-making-fixture.mjs'

const dir=await mkdtemp(join(tmpdir(),'team-desk-makings-'))
let demo,node
try {
  demo=await startDemo(dir,0,{members:['测试成员丙','测试成员丁'],pollHotspots:false})
  const author=makingApi(demo,'测试成员丁'), peer=makingApi(demo,'测试成员丙')
  const {call,upload,create,run}=author
  const deck=writeZip([{name:'ppt/slideLayouts/slideLayout1.xml',bytes:Buffer.from(
    '<p:sldLayout><p:cSld name="封面"><p:ph type="title"/></p:cSld></p:sldLayout>')}])
  const templateFile=await peer.upload('封面模板.pptx',deck)
  const originalPhoto=await upload('实拍参考.png',png)
  const note=await upload('私人任务资料.txt',Buffer.from('仅本次创作用'))
  const missing=await upload('会失效的附件.png',png)
  const longBody='第一行 {{主题}}\n'.repeat(400)+'正文末尾'
  const trial='保留 {{占位符}}\n'.repeat(180)+'试法末尾'
  const experience=await peer.call('POST','/materials',fullCard('experience',{title:'结论前置',body:longBody,data:{trial}}))
  await peer.call('PATCH','/materials/'+experience.id,{version:1,body:'新版正文',data:{trial:'新版试法'}})
  const excluded=await peer.call('POST','/materials',fullCard('experience',{title:'未选的独立经验'}))
  const template=await peer.call('POST','/materials',fullCard('template',{title:'团队封面模板',
    data:{attachments:[templateFile],materialUrl:''}}))
  const templateLink=await peer.call('POST','/materials',fullCard('template',{title:'公开可编辑模板',
    data:{materialUrl:'https://slides.example.test/public'}}))
  const refs=[{id:template.id,version:1,usage:'template'},{id:experience.id,version:1,usage:'instruction'}]
  const input={title:'中文复盘 PPT',brief:'必须用模板。仅本次创作对话',format:'slides',requiresTemplate:true,
    files:[originalPhoto,note],materials:[...refs,refs[1]]}
  await peer.call('POST','/makings',input,403,'foreign-file')
  const replay=await Promise.all([call('POST','/makings',input,200,'slides-1'),call('POST','/makings',input,200,'slides-1')])
  assert.deepEqual(replay[0],replay[1])
  const work=replay[0].artifact
  const endpoint='/makings/'+work.id, artifact='/artifacts/'+work.id
  const publicRow=await peer.call('GET',artifact)
  assert.equal(publicRow.data.making.returned,false)
  assert.equal(publicRow.data.materials.length,2)
  assert.equal(publicRow.data.attachments,undefined)
  assert.ok(!JSON.stringify(publicRow).includes('仅本次创作对话'))
  await peer.call('GET',endpoint,undefined,403)
  await peer.call('GET','/files/'+originalPhoto.id,undefined,404)
  await call('GET',endpoint+'/package',undefined,409)
  const initial=await call('PATCH',endpoint+'/files',{version:1,files:[originalPhoto.id,note.id]})
  assert.deepEqual([initial.stage,initial.status,initial.plan],['materials','started',null])
  await call('GET',endpoint+'/package',undefined,409)
  await call('PUT',endpoint+'/materials',{version:initial.version,materials:[]},422)
  const picked=await call('PUT',endpoint+'/materials',{version:initial.version,materials:refs})
  const historical=(await call('GET',endpoint+'/inputs')).references.find(ref=>ref.id===experience.id)
  assert.equal(historical.body,longBody)
  assert.equal(historical.instructions,trial)
  const offline=await run(endpoint+'/prepare',{version:picked.version})
  assert.equal(offline.status,'failed')
  assert.match(offline.problem,/等待本人模型/)
  assert.equal((await call('GET',endpoint)).version,picked.version)

  const cited=[originalPhoto.id,templateFile.id]
  const requests=[]
  node=await fakeMakingNode(demo,'测试成员丁',{calls:requests,respond(_task,input){
    if (input?.system.includes('{slides:[{title,bullets')) return {slides:[slide({title:'人工调整的第 1 页',layout:'封面',assets:cited})]}
  }})
  const first=await call('POST',endpoint+'/prepare',{version:picked.version},202,'prepare-1')
  assert.deepEqual(await call('POST',endpoint+'/prepare',{version:picked.version},202,'prepare-1'),first)
  await call('POST',endpoint+'/prepare',{version:picked.version},409,'prepare-concurrent')
  const operation=await waitFor(async()=>{
    const state=await call('GET','/operations/'+first.operationId)
    return state.status!=='running'&&state
  },'PPT 长操作')
  assert.equal(operation.status,'done',operation.problem)
  const planned=operation.result
  assert.equal(planned.plan.t7.slides[0].layout,'封面')
  assert.equal(requests.filter(item=>item.input?.system.includes('{slides:[{title,bullets')).length,1)
  const modelExcerpt=requests.find(item=>item.input?.system.includes('{slides:[{title,bullets')).input.evidence.find(item=>item.label==='结论前置')
  assert.ok(modelExcerpt.text.startsWith(longBody.slice(0,2400)))
  assert.doesNotMatch(modelExcerpt.text,/正文末尾/)
  await call('POST',endpoint+'/prepare',{version:picked.version},409,'prepare-stale')
  assert.equal((await call('GET',endpoint)).version,planned.version)
  assert.equal(requests.filter(item=>item.input?.system.includes('{slides:[{title,bullets')).length,1)
  const ready=await call('POST',endpoint+'/confirm-plan',{version:planned.version})
  assert.equal(ready.status,'ready')
  assert.equal(ready.planConfirmedVersion,ready.planVersion)
  await call('POST',endpoint+'/prepare',{version:planned.version},409,'prepare-stale-after-confirm')
  assert.equal(requests.filter(item=>item.input?.system.includes('{slides:[{title,bullets')).length,1)

  async function extract(id) {
    const path='/makings/'+id
    const info=await call('GET',path+'/package-info')
    const bytes=await call('GET',path+'/package')
    const entries=readZipEntries(bytes,()=>true)
    assert.ok(entries,'制作包必须是可读取的 ZIP')
    const entry=file=>{
      const data=entries.get(file)
      assert.ok(data,file)
      return data
    }
    const text=file=>entry(file).toString('utf8')
    for (const file of ['00-先读我.md','01-启动提示词.md','02-任务说明.md','03-制作方案.md','04-规则与验收.md',
      '05-交付与回传.md','manifest.json','全部内容合并版.md']) assert.ok(info.files.includes(file),file)
    assert.equal(text('01-启动提示词.md').trim(),info.launch.trim())
    const manifest=JSON.parse(text('manifest.json'))
    assert.equal(manifest.makingId,id)
    assert.equal(manifest.artifactId,id)
    assert.ok(manifest.taskCards['P-'+manifest.format])
    for (const file of manifest.files) {
      const data=entry(file.path)
      assert.equal(data.length,file.bytes)
      assert.equal(createHash('sha256').update(data).digest('hex'),file.sha256)
    }
    assert.doesNotMatch(text('全部内容合并版.md'),/未选的独立经验/)
    return {info,manifest,bytes,entry,text}
  }
  const slides=await extract(work.id)
  assert.match(slides.text('03-制作方案.md'),/人工调整的第 1 页/)
  assert.ok(slides.text('全部内容合并版.md').includes(longBody))
  assert.ok(slides.text('全部内容合并版.md').includes(trial))
  const deckName=slides.info.files.find(name=>name.endsWith('.pptx'))
  assert.deepEqual(slides.entry(deckName),deck)
  assert.match(slides.text('slides.json'),/封面/)
  assert.equal(slides.manifest.taskCards.T7,'v1')
  assert.equal(slides.manifest.model,'测试文字')
  assert.equal((await call('GET',endpoint)).linkPrompt,'none')
  await peer.call('GET',endpoint+'/package',undefined,403)

  const agent={goal:'输入一份素材清单，输出三个可核对的标题',examples:[{input:'教程',output:'标题 1'},{input:'案例',output:'标题 2'}],
    steps:[{action:'从实际资料开始',tool:'',input:'材料',output:'列表',human:'成员先核对，再交付'}],acceptance:['核对标题'],skillDraft:'# 成员 Skill'}
  const variants={
    image:{t6:{images:[imagePlan()]}},
    video:{t8:{totalSeconds:7,shots:[shot({assets:[originalPhoto.id]}),
      shot({visual:'插图',voiceover:'请看图',seconds:2,source:'生图关键帧',prompt:'图解流程'})]}},
    agent:{t9:agent}
  }
  async function manual(format,parts,input={}) {
    const created=await create(format,input)
    const path='/makings/'+created.id
    const picked=await call('PUT',path+'/materials',{version:created.version,materials:input.materials??[]})
    const planned=await call('PATCH',path+'/plan',{version:picked.version,plan:{format,...parts}})
    return {path,created,ready:await call('POST',path+'/confirm-plan',{version:planned.version})}
  }
  for (const [format,parts] of Object.entries(variants)) {
    const build=await manual(format,parts,{files:[originalPhoto]})
    const result=await extract(build.created.id)
    if (format==='image') {
      assert.match(result.text('prompts/图01.txt'),/A desk in warm light/)
      assert.match(result.text('03-制作方案.md'),/开工了/)
    } else if (format==='video') {
      assert.equal(result.text('subtitles.srt'),'1\n00:00:00,000 --> 00:00:05,000\n说结论\n\n2\n00:00:05,000 --> 00:00:07,000\n请看图\n\n')
      assert.ok(result.info.files.some(file=>file.startsWith('assets/footage/')))
      assert.match(result.text('shots.csv'),/prompts\/镜头02.txt/)
      assert.match(result.text('音乐版权说明.md'),/授权/)
    } else {
      assert.match(result.text('examples/样例01.md'),/标题 1/)
      assert.match(result.text('examples/样例02.md'),/标题 2/)
      assert.match(result.text('tests/验收用例.md'),/核对标题/)
    }
  }
  const linked=await manual('slides',{t7:{slides:[slide()]}},{materials:[{id:templateLink.id,version:1,usage:'template'}],
    requiresTemplate:true})
  const linkedZip=await extract(linked.created.id)
  assert.equal(linkedZip.manifest.links[0].url,'https://slides.example.test/public')
  assert.match(linkedZip.text('templates/模板说明.md'),/只能以链接形式/)

  const huge=await upload('超大必需.txt',Buffer.from('metadata boundary'))
  await demo.pool.query('UPDATE desk_files SET size=100663297 WHERE id=$1',[huge.id])
  const over=await manual('image',variants.image,{files:[huge]})
  const tooLarge=await call('GET',over.path+'/package',undefined,422)
  assert.match(tooLarge.error,/超大必需/)
  assert.equal((await call('GET',over.path)).linkPrompt,'none')
  const optional=await peer.upload('超大参考.png',png)
  const reference=await peer.call('POST','/materials',fullCard('file',{title:'备用公开配图',
    data:{attachments:[optional],materialUrl:'https://images.example.test/picture.png',
      card:{defaultUsage:'image-reference',fields:{description:'只看配色'}}}}))
  await demo.pool.query('UPDATE desk_files SET size=100663297 WHERE id=$1',[optional.id])
  const reduced=await manual('image',variants.image,{materials:[{id:reference.id,version:1,usage:'image-reference'}]})
  const reducedZip=await extract(reduced.created.id)
  assert.equal(reducedZip.manifest.links[0].url,'https://images.example.test/picture.png')
  assert.ok(!reducedZip.info.files.some(file=>file.endsWith(optional.name)))

  const received=await call('POST',endpoint+'/package-received',{version:ready.version})
  assert.equal(received.linkPrompt,'pending')
  assert.equal((await call('POST',endpoint+'/package-received',{version:ready.version})).version,received.version)
  const packFile=await upload('制作包.zip',slides.bytes)
  const currentArtifact=await call('GET',artifact)
  await peer.call('PATCH',artifact+'/handoff',{version:currentArtifact.version,files:[originalPhoto.id]},403)
  await call('PATCH',artifact+'/handoff',{version:currentArtifact.version,files:[originalPhoto.id]},409)
  const textOnly=await call('PATCH',artifact+'/handoff',{version:currentArtifact.version,title:'回传前可先改标题',body:'回传前补充说明'})
  assert.equal(textOnly.evaluationDue,undefined)
  assert.equal((await call('GET',endpoint)).stage,'package')
  await call('POST',endpoint+'/link-prompt-shown',{version:received.version})
  const returned=await call('PATCH',artifact+'/handoff',{version:textOnly.version,files:[originalPhoto.id],packageId:packFile.id,
    workUrl:'https://example.test/work'})
  assert.equal(returned.id,work.id)
  assert.equal(returned.evaluationDue,true)
  assert.equal(returned.data.making.returned,true)
  assert.equal((await call('GET',endpoint)).stage,'done')
  const stored=await call('PATCH',artifact+'/handoff',{version:returned.version,title:'回传后补充名称'})
  assert.equal(stored.evaluationDue,undefined)
  assert.deepEqual(await peer.call('GET','/files/'+originalPhoto.id),png)
  assert.deepEqual(await peer.call('GET','/files/'+packFile.id),slides.bytes)
  await peer.call('GET','/files/'+note.id,undefined,404)
  await peer.call('POST',artifact+'/comments',{body:'封面可以继续沿用。'})
  assert.equal((await call('GET',artifact+'/comments')).items[0].authorId,'测试成员丙')
  await peer.call('PUT',artifact+'/published-links',{version:stored.version,platform:'X',url:'https://example.test/post'},403)
  const one=await call('PUT',artifact+'/published-links',{version:stored.version,platform:'X',url:'https://example.test/post/x'})
  const two=await call('PUT',artifact+'/published-links',{version:one.version,platform:'Telegram',url:'https://example.test/post/tg'})
  const updated=await call('PUT',artifact+'/published-links',{version:two.version,id:two.data.handoff.publishedLinks[0].id,
    platform:'X',url:'https://example.test/post/edit'})
  assert.equal(updated.data.handoff.publishedLinks.length,2)
  const removed=await call('PUT',artifact+'/published-links',{version:updated.version,
    id:updated.data.handoff.publishedLinks.find(item=>item.platform==='X').id,remove:true})
  assert.deepEqual(removed.data.handoff.publishedLinks.map(item=>item.platform),['Telegram'])
  assert.equal((await demo.pool.query('SELECT count(*)::int AS n FROM desk_deliveries')).rows[0].n,0)
  const outside=await call('POST','/artifacts/external',{title:'外部作品',body:'未使用任何团队素材'},200,'outside')
  assert.equal(outside.data.handoff.external,true)
  const uses=(await peer.call('GET','/materials?library=1')).items
  assert.equal(uses.find(row=>row.id===excluded.id).materialUses,0)
  assert.equal(uses.find(row=>row.id===experience.id).materialUses,1)
  const broken=await manual('slides',{t7:{slides:[slide({assets:[missing.id]})]}},{files:[missing]})
  await demo.pool.query("UPDATE desk_files SET state='staging' WHERE id=$1",[missing.id])
  const problem=await call('GET',broken.path+'/package',undefined,422)
  assert.match(problem.error,/会失效的附件/)
  const repaired=await call('PATCH',broken.path+'/files',{version:broken.ready.version,files:[originalPhoto.id]})
  assert.equal(repaired.stage,'plan')
  assert.equal(repaired.planVersion,broken.ready.planVersion+1)
  assert.equal(repaired.planConfirmedVersion,null)
  assert.deepEqual(repaired.plan.t7.slides[0].assets,[])
  await call('GET',broken.path+'/package',undefined,409)
  const again=await call('POST',broken.path+'/confirm-plan',{version:repaired.version})
  assert.equal(again.stage,'package')
  assert.ok((await call('GET',broken.path+'/package-info')).files.some(file=>file.endsWith(originalPhoto.name)))
  console.log('制作包：四类、真实解压、摘要校验、容量与链接、D02 原快照、D03 租约与版本、D04 回传均已验证')
} finally {
  node?.stop()
  await demo?.stop()
  await rm(dir,{recursive:true,force:true,maxRetries:3})
}
