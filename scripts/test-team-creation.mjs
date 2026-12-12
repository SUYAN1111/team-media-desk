import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultSceneTags } from '../src/capability-rules.js'
import { startDemo } from '../service/demo.ts'
import { writeCoreVersion } from '../service/core.ts'
import { materialStats } from '../service/rankings.ts'
import { readZipEntries } from '../service/zip-read.ts'
import { fullCard } from './material-fixtures.mjs'
import { copyPlan, fakeMakingNode, imagePlan, makingApi, png, slide, waitFor } from './team-making-fixture.mjs'

const directory=await mkdtemp(join(tmpdir(),'desk-creation-'))
let demo,writer,other
try {
  demo=await startDemo(directory,0,{members:['甲','乙','管理员'],pollHotspots:false})
  const author=makingApi(demo,'甲'), peer=makingApi(demo,'乙')
  const {call,run,create,upload}=author
  const calls=[]
  let selectedPhoto,seenCandidates
  const scene=defaultSceneTags.scenes[1], needText=scene+'。面向新成员，说明内置流程。券面值20元'
  writer=await fakeMakingNode(demo,'甲',{calls,respond(task,input){
    if (input?.system.includes('{format,alternatives[],known:')) return {format:'copy',alternatives:[],
      known:{audience:{value:'新成员',evidence:'E1'},facts:{value:'券面值20元',evidence:'E1'}},
      missing:[{item:'length',question:'希望多少字？'}]}
    if (input?.system.includes('{items:[{id,role,reason}]}')) {
      if (input.evidence[0].text.includes('需要降级的推荐')) return {items:[{id:'无效条目'}]}
      seenCandidates=JSON.parse(input.evidence[1].text)
      return {items:[{id:seenCandidates.find(row=>row.id==='established-000').id,role:'instruction',reason:'贴合场景'}]}
    }
    if (input?.system.includes('{title,coverText,outline[]')) {
      const facts=input.evidence.find(item=>item.label==='成员填写的事实资料')
      return copyPlan({facts:facts?[{text:'券面值20元',evidence:facts.id}]:[],
        rulesApplied:input.payload.experience.map(item=>({rule:item.id,how:'结论前置'})),
        ...(input.payload.format==='post'&&{images:[{anchor:'开头后',caption:'实拍'},{anchor:'结尾前',caption:'图解'}]})})
    }
    if (input?.system.includes('{images:[{scene,prompt')) return {images:[
      imagePlan({references:[{fileId:selectedPhoto.id,role:'required-image'}]}),imagePlan({prompt:'a clear chart',overlayText:[]})
    ]}
    if (input?.system.includes('{slides:[{title,bullets')) {
      const {fromPage,toPage}=input.payload.section
      return {slides:Array.from({length:toPage-fromPage+1},(_,i)=>slide({title:'第 '+(fromPage+i)+' 页'}))}
    }
  }})
  other=await fakeMakingNode(demo,'乙',{capabilities:{image:false,vision:false}})
  const skillBody='---\nname: desk-check\ndescription: 团队正文校验\n---\n\n按实测步骤逐行检查。\n'
  const skill=await peer.call('POST','/materials',fullCard('skill',{title:'正文检查 Skill',
    data:{card:{formats:['copy','post'],scenes:[defaultSceneTags.scenes[0]],fields:{callable:'work',skillBody}}}}))
  const plugin=await peer.call('POST','/materials',fullCard('plugin',{title:'必须外部运行的插件',
    data:{card:{formats:['copy','post'],scenes:[defaultSceneTags.scenes[0]]}}}))
  const hidden=await peer.call('POST','/materials/drafts',fullCard('skill',{title:'作者的私有 Skill',
    data:{card:{fields:{callable:'work',skillBody}}}}))
  const skills=await call('GET','/skills/work')
  assert.deepEqual(skills.items.map(item=>item.metadata),[{materialId:skill.id,version:skill.version}])
  assert.equal(skills.items[0].content,skillBody)
  assert.ok(!skills.items.some(item=>item.metadata.materialId===hidden.id))

  const local=await upload('作者附件.txt',Buffer.from('确认过的材料'))
  const foreign=await peer.upload('同事附件.txt',Buffer.from('只提供只读入口'))
  const idea=await peer.call('POST','/ideas',{title:'用灵感做文案',body:needText,data:{attachments:[foreign.id]}})
  const prefill=await call('GET','/makings/ideas/'+idea.id+'/prefill')
  assert.deepEqual(prefill.files,[])
  assert.deepEqual(prefill.readonly,[{id:foreign.id,name:foreign.name}])
  assert.equal(prefill.brief,needText)
  const need=await run('/makings/need',{brief:needText,files:[local.id],idea:prefill.idea})
  assert.equal(need.status,'done',need.problem)
  assert.equal(need.result.known.facts.value,'券面值20元')
  assert.equal(need.result.missing[0].question,'希望多少字？')
  assert.equal(calls.find(row=>row.input?.system.includes('{format,alternatives[],known:')).input.evidence[1].text,
    '作者附件.txt · text/plain\n确认过的材料')
  const made=await create('copy',{title:prefill.title,brief:needText,idea:prefill.idea,files:[local.id],need:need.result})
  const path='/makings/'+made.id
  assert.equal(made.stage,'materials')
  assert.equal((await call('GET','/makings/mine')).items.find(item=>item.id===made.id).progress,'方案中')
  assert.ok(!(await call('GET','/artifacts/'+made.id)).body)

  // 60 old candidates, two matching new candidates, and one current-version exclusion.
  const fixture=fullCard('experience',{data:{card:{formats:['copy'],scenes:[scene]}}})
  for (const [index,id] of [...Array.from({length:60},(_,i)=>'established-'+String(i).padStart(3,'0')),
    'new-1','new-2','irrelevant'].entries()) {
    const title=index<60?scene+' 内置流程 新成员 券面值20元 '+index:'场景资料 '+id
    const {rows:[row]}=await demo.pool.query(
      "INSERT INTO desk_records(team_id,id,kind,subtype,author_id,title,body,data,first_published_at) "+
      "VALUES('demo',$1,'material','experience','乙',$2,$3,$4::jsonb,CASE WHEN $5 THEN now() ELSE now()-interval '60 days' END) RETURNING *",
      [id,title,fixture.body,JSON.stringify({...fixture.data,card:{...fixture.data.card,state:'published'}}),index===60||index===61])
    await writeCoreVersion(demo.pool,row)
  }
  for (let index=0;index<5;index++) {
    const source=await create('copy',{title:'统计档 '+index})
    await demo.pool.query("INSERT INTO desk_evaluations(team_id,id,artifact_id,author_id) VALUES('demo',$1,$2,$3)",
      ['score-'+index,source.id,index===0?'管理员':'乙'])
  }
  const scoreRow=(id,material,rating,reasons=[],days=0)=>demo.pool.query(
    "INSERT INTO desk_evaluation_items(team_id,evaluation_id,material_id,material_version,rating,reasons,updated_at) "+
    "VALUES('demo',$1,$2,1,$3,$4,now()-$5::integer*interval '1 day')",['score-'+id,material,rating,reasons,days])
  await scoreRow(0,'irrelevant','mid',['不相关'])
  await scoreRow(1,'irrelevant','down',['不相关'])
  await scoreRow(2,'irrelevant','up',[],91)
  await scoreRow(0,'established-000','up')
  await scoreRow(1,'established-000','mid',['一般'])
  await scoreRow(2,'established-000','down',['不相关'])
  await scoreRow(3,'established-000','down',['不好用'])
  await scoreRow(4,'established-000','up',[],91)
  const stats=await materialStats(demo.pool,'demo',{from:'2025-01-01',to:'2099-12-31',format:'copy'})
  assert.deepEqual(pick(stats.get('established-000')), {up:2,mid:1,downCounted:1,irrelevant:1,share:0.5})
  const rec1=await run(path+'/recommend',{version:made.version})
  assert.equal(rec1.status,'done',rec1.problem)
  assert.equal(seenCandidates.length,60)
  assert.deepEqual(seenCandidates.filter(row=>['new-1','new-2'].includes(row.id)).map(row=>row.id),['new-1','new-2'])
  assert.ok(!seenCandidates.some(row=>row.id==='irrelevant'))
  const referral=seenCandidates.find(row=>row.id==='established-000')
  assert.equal(referral.share,1/3)
  assert.equal(referral.up,1)
  assert.equal(referral.irrelevant,1)
  assert.ok(!('upvoters' in referral) && !JSON.stringify(seenCandidates).includes('管理员'))
  assert.ok(rec1.result.tryNew.length>0)
  const refs=[{id:skill.id,version:skill.version,usage:'instruction'}]
  const chosen=await call('PUT',path+'/materials',{version:made.version,materials:refs,recommendationId:rec1.result.id})
  const rec2=await run(path+'/recommend',{version:chosen.version})
  assert.equal(rec2.status,'done',rec2.problem)
  const picked=await call('PUT',path+'/materials',{version:chosen.version,materials:refs,recommendationId:rec2.result.id})
  const records=await demo.pool.query("SELECT id,chosen,chosen_at FROM desk_recommendations WHERE artifact_id=$1 ORDER BY created_at",[made.id])
  assert.deepEqual(records.rows.map(row=>row.id),[rec1.result.id,rec2.result.id])
  assert.equal(records.rows[1].chosen[0].id,skill.id)
  assert.ok(records.rows[1].chosen_at)
  const same=await call('PUT',path+'/materials',{version:picked.version,materials:refs,recommendationId:rec2.result.id})
  assert.equal((await demo.pool.query('SELECT chosen_at FROM desk_recommendations WHERE id=$1',[rec2.result.id])).rows[0].chosen_at.toISOString(),
    records.rows[1].chosen_at.toISOString())
  const selected=await call('GET',path+'/inputs')
  assert.ok(selected.groups.rules[0].text.startsWith('Skill：正文检查 Skill\n'))
  const plan=await prepare(run,path,same.version)
  const ready=await call('POST',path+'/confirm-plan',{version:plan.version})
  const edited=await call('PATCH',path+'/plan',{version:ready.version,plan:{...ready.plan,t5:{...ready.plan.t5,title:'成员确认的标题'}}})
  assert.deepEqual([edited.planVersion,edited.planConfirmedVersion],[ready.planVersion+1,null])
  await call('POST',path+'/generate',{version:edited.version},409)
  const confirmed=await call('POST',path+'/confirm-plan',{version:edited.version})

  const generation=await call('POST',path+'/generate',{version:confirmed.version},200,'generation-copy')
  assert.deepEqual(await call('POST',path+'/generate',{version:confirmed.version},200,'generation-copy'),generation)
  assert.equal(generation.making.stage,'generating')
  await jobDone(call,generation)
  const draft=await call('GET','/drafts/'+generation.recordId)
  const editing=await call('GET',path)
  assert.equal(editing.linkPrompt,'pending')
  assert.equal(draft.body,'替身模型写出的正文')
  assert.equal(draft.title,'成员确认的标题')
  await call('POST',path+'/finalize',{version:editing.version,draftVersion:draft.version},409)
  const shown=await call('POST',path+'/link-prompt-shown',{version:editing.version})
  const finalized=await call('POST',path+'/finalize',{version:shown.version,draftVersion:draft.version})
  assert.equal(finalized.artifact.body,draft.body)
  assert.equal(finalized.evaluationDue,true)
  assert.equal((await call('GET',path)).stage,'done')
  assert.ok(!(await call('GET','/makings/mine')).items.some(item=>item.id===made.id))
  const activity=(await demo.pool.query(
    "SELECT metric,source_id,draft_id FROM desk_activity WHERE draft_id=$1 OR source_id=$1 ORDER BY metric",[made.id])).rows
  assert.deepEqual(activity.map(row=>row.metric),['artifacts','ideaUses','materialUses'])
  assert.equal(activity.find(row=>row.metric==='ideaUses').source_id,idea.id)
  const audit=(await demo.pool.query(
    "SELECT card_id,stage,card_version,evidence FROM desk_ai_runs WHERE subject_id=$1 AND status='ok' ORDER BY created_at",[made.id])).rows
  assert.deepEqual(audit.map(row=>[row.card_id,row.stage,row.card_version]),[
    ['T4','main',1],['T4','main',1],['T5','plan',1],['T5','body',1]])
  assert.ok(audit.filter(row=>row.card_id==='T5').every(row=>row.evidence.some(item=>
    item.source.id===skill.id && item.source.version===skill.version)))

  selectedPhoto=await peer.upload('必须原样保留.png',png)
  const appearance=await peer.upload('参考外观.png',png)
  const fileCard=(title,file,usage)=>peer.call('POST','/materials',fullCard('file',{title,data:{
    materialUrl:'',attachments:[file],card:{formats:['post'],defaultUsage:usage}}}))
  const photo=await fileCard('原图',selectedPhoto,'required-image')
  const styleImage=await fileCard('外观',appearance,'image-reference')
  const post=await create('post')
  const postPath='/makings/'+post.id
  const postPicked=await call('PUT',postPath+'/materials',{version:post.version,materials:[
    {id:photo.id,version:photo.version,usage:'required-image'},
    {id:styleImage.id,version:styleImage.version,usage:'image-reference'}
  ]})
  const postPlan=await prepare(run,postPath,postPicked.version)
  const postReady=await call('POST',postPath+'/confirm-plan',{version:postPlan.version})
  const visual=calls.find(row=>row.task.kind==='vision')
  assert.equal(visual.task.payload.images.length,1)
  assert.ok(!JSON.stringify(visual.task.payload).includes('必须原样保留.png · data:'))
  const postJob=await call('POST',postPath+'/generate',{version:postReady.version,allowImage:true})
  await jobDone(call,postJob)
  const postDraft=await call('GET','/drafts/'+postJob.recordId)
  assert.ok(postDraft.data.attachments.some(file=>file.id===selectedPhoto.id))
  assert.deepEqual(await call('GET','/files/'+selectedPhoto.id),png)
  assert.equal(postDraft.data.production.assets.length,2)
  const imageRequests=calls.filter(row=>row.task.kind==='image').map(row=>row.task.payload.prompt)
  assert.deepEqual(imageRequests,['a clear chart'])
  assert.equal(postDraft.data.production.assets[0].file.id,selectedPhoto.id)
  await call('POST','/generations/'+postJob.id+'/regenerate',{version:postDraft.version,target:'image:0'},400)
  const redraw=await call('POST','/generations/'+postJob.id+'/regenerate',{version:postDraft.version,target:'image:1'})
  await jobDone(call,redraw)
  assert.equal((await demo.pool.query("SELECT count(*)::int AS n FROM desk_ai_runs WHERE subject_id=$1 AND stage='image' AND status='ok'",[post.id])).rows[0].n,2)
  assert.equal(calls.filter(row=>row.task.kind==='image').length,2)

  const noImage=await peer.create('post')
  const noImagePath='/makings/'+noImage.id
  const noImagePicked=await peer.call('PUT',noImagePath+'/materials',{version:noImage.version,materials:[]})
  const noImagePlan=await prepare(peer.run,noImagePath,noImagePicked.version)
  const noImageReady=await peer.call('POST',noImagePath+'/confirm-plan',{version:noImagePlan.version})
  const noImageJob=await peer.call('POST',noImagePath+'/generate',{version:noImageReady.version,allowImage:false})
  await jobDone(peer.call,noImageJob)
  const noImageDraft=await peer.call('GET','/drafts/'+noImageJob.recordId)
  assert.match(noImageDraft.data.production.notice,/开启生图后可直接出图/)
  const imageZIP=unpack(await peer.call('POST',noImagePath+'/image-package'))
  assert.match(imageZIP.get('03-制作方案.md').toString(),/替身模型写出的正文[\s\S]*开场后/)
  assert.ok(imageZIP.has('prompts/图01.txt'))
  assert.equal((await peer.call('GET',noImagePath)).stage,'editing')

  const external=await create('copy',{brief:'按外部工具生成；秘密链接 https://example.test/private?token=PLACEHOLDER'})
  const externalPath='/makings/'+external.id
  const outsidePicked=await call('PUT',externalPath+'/materials',{version:external.version,
    materials:[{id:plugin.id,version:plugin.version,usage:'instruction'}]})
  assert.equal(outsidePicked.packageReason[0].materialId,plugin.id)
  const outsidePlan=await prepare(run,externalPath,outsidePicked.version)
  const outsideReady=await call('POST',externalPath+'/confirm-plan',{version:outsidePlan.version})
  assert.equal(outsideReady.stage,'package')
  await call('POST',externalPath+'/generate',{version:outsideReady.version},409)
  const extZip=unpack(await call('GET',externalPath+'/package'))
  assert.match(extZip.get('工具清单.md').toString(),/必须外部运行的插件/)
  assert.doesNotMatch(extZip.get('03-制作方案.md').toString(),/替身模型写出的正文/)
  assert.ok([...extZip.values()].every(bytes=>!bytes.includes('PLACEHOLDER')))

  const slides=await create('slides',{brief:'给团队讲 16 页入门步骤。'})
  const slidesPath='/makings/'+slides.id
  const slidesSelected=await call('PUT',slidesPath+'/materials',{version:slides.version,materials:[]})
  const deck=await prepare(run,slidesPath,slidesSelected.version)
  assert.deepEqual(calls.filter(row=>row.input?.system.includes('{slides:[{title,bullets')).map(row=>row.input.payload.section),
    [{fromPage:1,toPage:10},{fromPage:11,toPage:16}])
  assert.equal(deck.plan.t7.slides[15].title,'第 16 页')
  assert.equal(deck.plan.t7.slides.length,16)

  const fallback=await create('copy',{brief:'需要降级的推荐'})
  const degraded=await run('/makings/'+fallback.id+'/recommend',{version:fallback.version})
  assert.equal(degraded.status,'done',degraded.problem)
  assert.equal(degraded.result.degraded,true)
  assert.deepEqual(degraded.result.items,[])
  const {rows:[failedRun]}=await demo.pool.query('SELECT status FROM desk_ai_runs WHERE id=$1',[degraded.result.runId])
  assert.equal(failedRun.status,'invalid')
  const resumed=await call('GET','/makings/'+fallback.id)
  assert.equal(resumed.recommendation.id,degraded.result.id)
  assert.equal(resumed.recommendation.degraded,true)

  const aiBefore=(await demo.pool.query('SELECT count(*)::int AS n FROM desk_ai_runs')).rows[0].n
  const blankInput={entry:'blank',title:'成员亲写',brief:'不开启个人模型',format:'copy'}
  const blank=await call('POST','/makings',blankInput,200,'blank-copy')
  assert.deepEqual(await call('POST','/makings',blankInput,200,'blank-copy'),blank)
  assert.ok(blank.draftId)
  const blankPath='/makings/'+blank.id
  await call('POST',blankPath+'/recommend',{version:blank.version},409,'blank-rec')
  await call('POST',blankPath+'/prepare',{version:blank.version},409,'blank-plan')
  await call('POST',blankPath+'/generate',{version:blank.version},409)
  await call('POST','/drafts/'+blank.draftId+'/generate',{version:1},409)
  await call('POST','/drafts/'+blank.draftId+'/visual-plan',{version:1},409)
  const blankPick=await call('PUT',blankPath+'/materials',{version:blank.version,materials:[
    {id:plugin.id,version:plugin.version,usage:'instruction'}]})
  assert.equal(blankPick.stage,'editing')
  assert.deepEqual(blankPick.packageReason,[])
  assert.equal(blankPick.materials[0].external,'plugin')
  await call('GET',blankPath+'/package',undefined,409)
  const blankDraft=await call('PATCH','/drafts/'+blank.draftId,{version:blankPick.draftVersion,body:'成员自己写的稿件。'})
  await call('POST',blankPath+'/finalize',{version:blankPick.version,draftVersion:blankDraft.version},409)
  const returnReady=await call('POST',blankPath+'/prepare-return',{version:blankPick.version})
  assert.equal(returnReady.linkPrompt,'pending')
  const blankShown=await call('POST',blankPath+'/link-prompt-shown',{version:returnReady.version})
  const blankDone=await call('POST',blankPath+'/final-copy',{version:blankShown.version,draftVersion:blankDraft.version})
  assert.equal(blankDone.body,'成员自己写的稿件。')

  const blankPpt=await create('slides',{entry:'blank',title:'空白 PPT'})
  const blankSlidesPath='/makings/'+blankPpt.id
  const waiting=await call('PUT',blankSlidesPath+'/materials',{version:blankPpt.version,materials:[]})
  const blankZip=unpack(await call('GET',blankSlidesPath+'/package'))
  assert.match(blankZip.get('03-制作方案.md').toString(),/本次没有 AI 方案/)
  assert.match(blankZip.get('01-启动提示词.md').toString(),/先按任务说明产出逐页大纲/)
  assert.ok(![...blankZip.keys()].some(path=>path==='slides.json'||path.startsWith('prompts/')))
  const blankReceived=await call('POST',blankSlidesPath+'/package-received',{version:waiting.version})
  await call('POST',blankSlidesPath+'/link-prompt-shown',{version:blankReceived.version})
  const blankArtifact=await call('GET','/artifacts/'+blankPpt.id)
  const blankReturned=await call('PATCH','/artifacts/'+blankPpt.id+'/handoff',
    {version:blankArtifact.version,workUrl:'https://example.test/my-presentation'})
  assert.equal(blankReturned.evaluationDue,true)
  assert.equal((await demo.pool.query('SELECT count(*)::int AS n FROM desk_ai_runs')).rows[0].n,aiBefore)
  assert.equal((await demo.pool.query("SELECT count(*)::int AS n FROM desk_activity WHERE metric='materialUses' AND draft_id=$1",[blank.id])).rows[0].n,1)
  const legacy=await create('image')
  await demo.pool.query("UPDATE desk_records SET data=data#-'{making,entry}' WHERE id=$1",[legacy.id])
  await demo.pool.query("UPDATE desk_makings SET stage='done',plan=$2::jsonb WHERE id=$1",[legacy.id,
    JSON.stringify({main:'旧方案',extra:'',entries:[]})])
  assert.equal((await call('GET','/makings/'+legacy.id)).plan.main,'旧方案')
  await call('PATCH','/makings/'+legacy.id+'/files',{version:legacy.version},409)
  const oldDraft=await call('POST','/drafts',{title:'旧路由仍可读'})
  await call('POST','/drafts/'+oldDraft.id+'/generate',{version:oldDraft.version},410)
  await call('POST','/drafts/'+oldDraft.id+'/visual-plan',{version:oldDraft.version},410)
  console.log('一键创作：T3–T9、排名样本、版本、正文和配图、外部接管、空白入口、Skill 及灵感归因通过')
} finally {
  writer?.stop()
  other?.stop()
  await demo?.stop()
  await rm(directory,{recursive:true,force:true,maxRetries:3})
}

function pick(stats) {
  const {up,mid,downCounted,irrelevant,share}=stats
  return {up,mid,downCounted,irrelevant,share}
}
async function prepare(run,path,version) {
  const operation=await run(path+'/prepare',{version})
  assert.equal(operation.status,'done',operation.problem)
  return operation.result
}
async function jobDone(call,job) {
  const status=await waitFor(async()=>{
    const value=await call('GET','/generations/'+job.id)
    return ['done','failed','cancelled'].includes(value.status)&&value
  },job.id)
  assert.equal(status.status,'done',status.detail)
}
function unpack(bytes) {
  const zip=readZipEntries(bytes,()=>true)
  assert.ok(zip)
  return zip
}
