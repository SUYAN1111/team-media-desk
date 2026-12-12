import { createHash } from 'node:crypto'
import { productFormats, usageLabels } from '../src/capability-rules.js'
import { makingInputGroups, makingNeedFields } from '../src/making-formats.js'
import { failure } from './auth.ts'
import { find, transaction } from './core.ts'
import { readFileBytes } from './files.ts'
import { checkMakingVersion, confirmedPlan, ownMaking, transition, viewMaking } from './making-flow.ts'
import { selectedInputs } from './making-plan.ts'
import { definitionOf } from './task-cards.ts'
import { writeZip } from './making-zip.ts'
import { directStorage, redirectObject, storeTemporaryPackage, usesDirectStorage } from './direct-files.ts'
import { downloadDisposition } from './file-types.ts'
import { startOperation } from './operations.ts'

const prefix = '/v1/teams/:teamId/makings/:id'
const maxBytes = 96 * 1024 * 1024
const numbered = (index, width=2) => String(index+1).padStart(width,'0')
const cleanFilename = name => name.replace(/[\\/:*?"<>|\x00-\x1f]/g,'_')
  .slice(0,100).replace(/[. ]+$/,'') || '附件'
const list = items => items.filter(Boolean).map(item=>'- '+item).join('\n')
const section = (title,content) => '## '+title+'\n\n'+(content||'待补')
const json = value => JSON.stringify(value,null,2)
const shown = value => typeof value==='string' ? value : json(value??'待补')
const fileId = file => typeof file==='string' ? file : file.id
const sensitive = /token|signature|password|credential|secret|(?:^|[-_])key(?:$|[-_])|apikey|accesskey|(?:^|[-_])auth(?:$|[-_])|^sig$/i

function nonSecretLink(link) {
  const url=new URL(link.replaceAll('&amp;','&'))
  if (!['http:','https:'].includes(url.protocol) || url.username || url.password ||
      [...url.searchParams.keys()].some(key=>sensitive.test(key))) return ''
  return url.href
}

export function exportableLink(link,env=process.env) {
  try {
    const safe=nonSecretLink(link)
    if (!safe) return ''
    const url=new URL(safe), bucket=env.S3_BUCKET?.toLowerCase()
    const endpoint=env.S3_ENDPOINT ? new URL(env.S3_ENDPOINT).hostname : ''
    if (endpoint && (url.hostname===endpoint || url.hostname.endsWith('.'+endpoint))) return ''
    if (bucket && (url.hostname.startsWith(bucket+'.s3') ||
        (/^s3[.-]/.test(url.hostname) && /\.amazonaws\.com(?:\.cn)?$/i.test(url.hostname) &&
          decodeURIComponent(url.pathname).startsWith('/'+bucket+'/')))) return ''
    return safe
  } catch { return '' }
}

function packageText(text) {
  const unsafe='链接不能对外分享，未放入'
  return text.replace(/\[([^\]\n]+)\]\(([^)\r\n]+)\)/g,(whole,label,target)=>{
    const url=/^<?(https?:\/\/[^>\s]+)>?(?:\s|$)/iu.exec(target)?.[1]
    return url && !exportableLink(url) ? label+'（'+unsafe+'）' : whole
  }).replace(/https?:\/\/[^\s<>"'（）【】\x60]+/giu,raw=>{
    const value=raw.replace(/[),.;，。]+$/u,'')
    return exportableLink(value) ? raw : '（'+unsafe+'）'+raw.slice(value.length)
  })
}

const deliverableTypes = {
  copy:[['文稿','md']],post:[['文稿','md'],['图NN','png 或 jpg']],
  image:[['图NN','png 或 jpg'],['无文字底图（可选）','png']],
  slides:[['演示文稿','pptx'],['预览（可选）','pdf']],
  video:[['视频','mp4'],['封面','jpg'],['工程文件（可选）','zip']],
  agent:[['可运行 Skill 或插件目录','zip'],['验收运行结果','md']]
}
const blankPlan = {
  copy:'文稿大纲',post:'文稿大纲和配图方案',image:'画面方案',
  slides:'逐页大纲',video:'分镜',agent:'流程与样例'
}

function assetRole(file,selected,making) {
  const roles=file.roles??[]
  if (roles.includes('required-image')) return {directory:'assets/must-use',role:'必须使用',required:true}
  if (roles.includes('template') || (roles.includes('任务附件') && /\.(pptx?|potx?|odp)$/i.test(file.name)))
    return {directory:'templates',role:'模板',required:true}
  if (making.plan?.t8?.shots.some(shot=>shot.source==='实拍' && shot.assets.includes(file.id)))
    return {directory:'assets/footage',role:'实拍素材',required:true}
  const delivered=roles.includes('任务附件') || roles.includes('attachment') || roles.includes('当前文稿附件')
  if (delivered) return {directory:'assets/delivery',role:'交付附件',required:true}
  if (roles.includes('image-reference') || (file.type?.startsWith('video/') && !roles.includes('instruction')))
    return {directory:'assets/reference',role:'只作参考',required:false}
  if (making.entry==='ai' && making.plan?.t7 && roles.includes('reference') && /\.csv$/i.test(file.name))
    return {directory:'data',role:'图表数据',required:true}
  const material=selected.references.find(item=>item.files.includes(file.id))
  return {directory:material?.folder??'assets',role:roles.includes('instruction')?'规则':'事实资料',required:true}
}

function materialCard(ref,names) {
  const details=Object.entries(ref.fields??{}).filter(([key,value])=>key!=='skillBody' && key!=='linkOnly' &&
    value!=='' && value!==null && value!==undefined)
  return ['# '+ref.title+' · v'+ref.version,'本次用法：'+(usageLabels[ref.usage]??ref.usage),
    ref.notFor && '不适用：'+ref.notFor,ref.body,ref.instructions,
    ...details.map(([key,value])=>'**'+key+'**\n\n'+shown(value)),
    ref.kind==='skill' && ref.fields.skillBody && section('Skill 正文',ref.fields.skillBody),
    ref.kind==='skill' && !ref.fields.skillBody && '需要你自己安装。',
    ref.entry && (exportableLink(ref.entry) ? '获取入口（需要你自己打开）：'+ref.entry : '此素材的链接不能对外分享，未放入。'),
    ref.files.length>0 && section('包含的文件',list(ref.files.map(id=>names.get(id))))]
    .filter(Boolean).join('\n\n')
}

function timeline(milliseconds) {
  const time=(divisor,modulus,width=2)=>String(Math.floor(milliseconds/divisor)%modulus).padStart(width,'0')
  return String(Math.floor(milliseconds/3600000)).padStart(2,'0')+':'+time(60000,60)+':'+time(1000,60)+','+time(1,1000,3)
}

const csv = rows => rows.map(row=>row.map(value=>'"'+String(value??'').replaceAll('"','""')+'"').join(',')).join('\r\n')+'\r\n'

function writeTypeDetails(add,record,names,mode) {
  const {making,format,selected,draft}=record
  const {t5,t6,t7,t8,t9}=making.plan??{}
  const blocks=[], checks=[]
  if (mode==='image' || mode==='editor') {
    blocks.push(section('文稿',draft.body))
  } else if (t5) {
    blocks.push(section('策划', ['标题：'+t5.title,'封面字：'+t5.coverText,'目标字数：'+t5.length,
      list(t5.outline),'事实及出处：',list(t5.facts.map(fact=>fact.text+' · '+shown(fact.evidence))),
      '规则落实：',list(t5.rulesApplied.map(row=>row.rule+' · '+row.how)),
      '提示词变量：'+json(t5.promptVariables)].join('\n\n')))
    checks.push('文稿字数符合要求','产品事实全部来自事实资料','逐条落实经验规则')
  }
  if (t6) {
    t6.images.forEach((image,index)=>{
      const title='图'+numbered(index), position=t5?.images?.[index]
      if (!image.prompt?.trim()) throw failure(422,'请补齐'+title+'的生图提示词')
      const references=image.references.map(ref=>[names.get(ref.fileId)??ref.fileId,usageLabels[ref.role]].join(' · '))
      const prompt=['中文：'+image.prompt,'英文：'+(image.promptEn||'待补'),
        '不想出现的内容：'+(image.negative||'以任务说明中的禁止元素为准')].join('\n\n')
      blocks.push(section(title,[image.scene,'尺寸：'+image.size,position && '位置：'+position.anchor+' · '+position.caption,
        '上图文字：\n'+image.overlayText.join('\n'),list(references),...(t6.notices??[]),prompt].filter(Boolean).join('\n\n')))
      add('prompts/'+title+'.txt',prompt,'生图提示词')
    })
    checks.push('图片尺寸和配图位置正确','叠加文字逐字核对','必须元素齐全且没有禁止元素')
  }
  if (t7) {
    const slides=t7.slides.map(slide=>({...slide,assets:slide.assets.map(id=>names.get(id)??id)}))
    add('slides.json',json({slides}),'逐页大纲')
    slides.forEach((slide,index)=>{
      blocks.push(section('第'+(index+1)+'页 · '+slide.title,
        [list(slide.bullets),'版式：'+(slide.layout||'按可编辑模板核对'),'讲者备注：'+slide.notes,list(slide.assets)]
          .filter(Boolean).join('\n\n')))
    })
    checks.push('每页一个观点且不超过五条要点，每条不超过三十字','文字没有溢出','模板替换位置已核对','图表数据与事实资料一致')
  }
  if (t8) {
    const rows=[['序号','时长（秒）','景别和运镜','画面','旁白','字幕','音效音乐','素材来源']]
    const srt=[], voice=[]
    let milliseconds=0
    t8.shots.forEach((shot,index)=>{
      const number=numbered(index), start=milliseconds
      milliseconds+=Math.round(shot.seconds*1000)
      const visual=shot.assets.map(id=>names.get(id)??id).join('、')
      const subtitle=shot.subtitle??shot.voiceover??''
      const source=visual || (shot.source==='生图关键帧'?'待生成 · prompts/镜头'+number+'.txt':shot.source)
      rows.push([index+1,shot.seconds,shot.camera,shot.visual,shot.voiceover,subtitle,shot.audio,source])
      srt.push((index+1)+'\n'+timeline(start)+' --> '+timeline(milliseconds)+'\n'+(subtitle.trim()?subtitle:'\u200b'))
      voice.push(section('镜头 '+number,shot.voiceover||'（无旁白）'))
      if (shot.prompt) add('prompts/镜头'+number+'.txt',shot.prompt,'关键帧提示词')
      blocks.push(section('镜头 '+number,[shot.visual,'时长：'+shot.seconds+' 秒；来源：'+source,
        shot.camera,shot.voiceover,subtitle!==shot.voiceover && subtitle,shot.audio].filter(Boolean).join('\n\n')))
    })
    const measured=milliseconds/1000
    if (Math.abs(measured-t8.totalSeconds)>t8.totalSeconds*0.1+0.12)
      throw failure(422,'分镜总时长与要求不一致')
    add('shots.csv',csv(rows),'分镜表')
    add('subtitles.srt',srt.join('\n\n')+'\n','字幕')
    add('voiceover.md',voice.join('\n\n'),'旁白')
    add('音乐版权说明.md','对每段音乐或音效核对来源、授权范围和署名要求。未核对授权的音频暂缓使用。','版权')
    checks.push('总时长、画面比例符合需求','字幕和旁白一致','核对开头三秒、品牌元素及音乐版权')
  }
  if (t9) {
    if (t9.examples.length<2) throw failure(422,'请填写至少两组 Agent 输入输出样例')
    t9.examples.forEach((example,index)=>add('examples/样例'+numbered(index)+'.md',
      section('输入',shown(example.input))+'\n\n'+section('期望输出',shown(example.output)),'输入输出样例'))
    add('skills/新 Skill 草稿/SKILL.md',t9.skillDraft,'Skill 草稿')
    add('tests/验收用例.md',list(t9.acceptance),'验收用例')
    const steps=t9.steps.map((step,index)=>{
      const tool=selected.references.find(ref=>ref.id===(step.tool?.id??step.tool))
      return section('第 '+(index+1)+' 步 · '+step.action,[tool && '工具：'+tool.title+(tool.kind==='plugin'?'（外部使用）':''),
        '输入：'+shown(step.input),'输出：'+shown(step.output),'人工决定及失败处理：'+(step.human||'按验收清单核对，异常交成员确认')]
        .filter(Boolean).join('\n\n'))
    })
    blocks.push(section('目标',t9.goal),...steps)
    checks.push('每一步都有输入输出',...t9.acceptance)
  }
  return {blocks,checks}
}

async function packageRecord(tx,actor,id,mode) {
  const record=await ownMaking(tx,actor,id)
  const {making,artifact,format}=record
  if (!artifact.data.making?.entry) {
    if (mode!=='external' || making.status!=='ready' || !making.plan || format==='copy') throw failure(409,'旧制作方案未确认')
    return {...record,legacy:true,selected:await selectedInputs(tx,actor,artifact,making)}
  }
  if (mode!=='external' && (making.entry!=='ai' || !making.draft_id || !['editing','done'].includes(making.stage) ||
      (mode==='image' && format!=='post'))) throw failure(409,'请先生成并打开文稿')
  if (mode==='external' && (making.stage!=='package' && !(making.stage==='done' && making.package_received_at)))
    throw failure(409,'请先进入接管包阶段')
  if (making.entry==='ai' && !confirmedPlan(making)) throw failure(409,'请先确认方案')
  const selected=await selectedInputs(tx,actor,artifact,making)
  const draft=mode==='external' ? null : await find(tx,actor,'draft',making.draft_id)
  if (draft) for (const file of draft.data.attachments??[]) {
    if (selected.files.some(entry=>entry.id===fileId(file))) continue
    const {rows:[meta]}=await tx.query("SELECT id,name,mime AS type,size FROM desk_files WHERE team_id=$1 AND id=$2 AND state='ready'",
      [actor.teamId,fileId(file)])
    if (meta) selected.files.push({...meta,size:Number(meta.size),roles:['当前文稿附件']})
  }
  const card='P-'+(mode==='image'?'image':format)
  const {rows:[active]}=await tx.query(
    'SELECT version,instructions,prohibitions FROM desk_task_card_active JOIN desk_task_card_versions USING (team_id,card_id,version) WHERE team_id=$1 AND card_id=$2',
    [actor.teamId,card])
  const runIds=Object.values(making.run_ids??{}).flat()
  const {rows:runs}=await tx.query("SELECT card_id,card_version,model_label,stage FROM desk_ai_runs WHERE team_id=$1 AND id=ANY($2::text[]) AND status='ok' ORDER BY created_at,id",
    [actor.teamId,runIds])
  const {rows:[pref]}=await tx.query('SELECT data FROM desk_preferences WHERE team_id=$1 AND user_id=$2',[actor.teamId,actor.id])
  return {...record,selected,draft,card,active:active??{...definitionOf(card),version:1},runs,prefs:pref?.data}
}

async function assemble(pool,actor,record,mode,capacity=0) {
  const {artifact,making,format,selected,card,active,runs,prefs}=record
  const label=productFormats[format].label
  selected.references.forEach((item,index)=>item.folder='materials/M'+numbered(index)+'-'+cleanFilename(item.title))
  const entries=[], names=new Map(), links=[], notices=[]
  const known=making.need?.known??{}, openQuestions=(making.need?.missing??[]).map(item=>item.question??item)
  const deliverables=deliverableTypes[mode==='image'?'image':format].map(([name,format])=>({name:name+'-'+making.id,format}))
  function add(name,content,role,material=null) {
    const bytes=Buffer.isBuffer(content) ? content : Buffer.from(packageText(String(content))+'\n')
    entries.push({name,bytes,role,materialId:material?.id??null,materialVersion:material?.version??null})
  }
  const files=selected.files.map((file,index)=>({...file,index,...assetRole(file,selected,making)}))
  const largest=list(files.filter(file=>file.required).sort((a,b)=>b.size-a.size).slice(0,4)
    .map(file=>file.name+' · '+(file.size/1024/1024).toFixed(1)+' MB'))
  const tooLarge=()=>failure(422,'接管包超过 96 MB，请减少「必须使用」的素材或附件后再下载。\n'+largest)
  let bytes=files.filter(file=>file.required).reduce((sum,file)=>sum+file.size,0)
  if (bytes>maxBytes) throw tooLarge()
  const excluded=new Set()
  for (const file of files) {
    if (!file.required && bytes+file.size>maxBytes-capacity) { excluded.add(file.id); continue }
    if (!file.required) bytes+=file.size
    const name=file.directory+'/'+numbered(file.index,3)+'-'+cleanFilename(file.name)
    const material=selected.references.find(item=>item.files.includes(file.id))
    try {
      const {bytes:body}=await readFileBytes(pool,actor.teamId,file.id,{maxBytes})
      if (body.length!==file.size) throw Error('读取大小不一致')
      add(name,body,file.role,material)
      names.set(file.id,name)
    } catch {
      throw failure(422,'无法读取「'+file.name+'」，请补传或调整本次用料')
    }
  }
  const templateNotes=[], referenceNotes=[], tools=[], cards=[]
  for (const ref of selected.references) {
    const path=ref.folder+'/card.md', content=materialCard(ref,names)
    add(path,content,'素材卡',ref)
    cards.push(content)
    const entry=ref.entry && exportableLink(ref.entry)
    if (ref.entry && !entry) notices.push('「'+ref.title+'」的链接不能对外分享，未放入。')
    if (entry && (!ref.files.length || ref.files.some(id=>excluded.has(id)) || ref.fields.linkOnly ||
        ref.kind==='plugin' || ref.kind==='skill' && !ref.fields.skillBody))
      links.push({url:entry,role:usageLabels[ref.usage]??ref.usage,note:ref.title+'：需要你自己打开'})
    const missing=ref.files.filter(id=>excluded.has(id))
    if (missing.length && !entry) notices.push('以下参考素材因体积过大未放入：'+missing.map(id=>files.find(file=>file.id===id)?.name).join('、'))
    if (ref.usage==='template')
      templateNotes.push(section(ref.title,[ref.fields.structure,ref.fields.replaceSlots,list(ref.files.map(id=>names.get(id))),
        ref.fields.linkOnly && '这个模板只能以链接形式交给外部 AI',entry].filter(Boolean).join('\n\n')))
    if (ref.usage==='image-reference')
      referenceNotes.push(section(ref.title,[ref.fields.description,list(ref.files.map(id=>names.get(id)))].filter(Boolean).join('\n\n')))
    if (ref.kind==='skill' && ref.fields.skillBody) {
      add('skills/'+ref.folder.slice('materials/'.length)+'/SKILL.md',Buffer.from(packageText(ref.fields.skillBody)),'Skill',ref)
    }
    if (ref.kind==='plugin') tools.push(section(ref.title,[entry && '获取方式：'+entry,
      ref.fields.step && '使用步骤：'+ref.fields.step,ref.fields.start && '开始方法：'+ref.fields.start,
      ref.fields.cost && '费用：'+ref.fields.cost,ref.fields.account && '账号要求：'+ref.fields.account].filter(Boolean).join('\n\n')))
  }
  if (templateNotes.length) add('templates/模板说明.md',templateNotes.join('\n\n'),'模板说明')
  if (referenceNotes.length) add('assets/reference/借鉴点.md',referenceNotes.join('\n\n'),'参考说明')
  if (tools.length) add('工具清单.md',tools.join('\n\n'),'工具')
  const blank=making.entry==='blank' && mode==='external'
  const provenance=runs.filter(run=>run.stage!=='body' && run.stage!=='image')
  const models=[...new Set(provenance.filter(run=>['T5','T6','T7','T8','T9'].includes(run.card_id)).map(run=>run.model_label).filter(Boolean))]
  const info={
    packageVersion:1,makingId:making.id,artifactId:artifact.id,format,title:artifact.title,createdAt:new Date().toISOString(),
    taskCards:{...Object.fromEntries(runs.map(run=>[run.card_id,'v'+run.card_version])),[card]:'v'+active.version},
    model:models.join('、'),links,deliverables,openQuestions
  }
  const intro=blank ? '请先按任务说明产出'+blankPlan[format]+'，再做成品。' : ''
  const launch=[section('Agent 版',active.instructions+'\n\n禁止：'+active.prohibitions+'\n\n'+intro),
    section('对话版',active.instructions+'\n\n禁止：'+active.prohibitions+'\n\n'+intro+
      '\n请上传「全部内容合并版.md」和 assets 中的必要图片，按标注用途读取。')].join('\n\n')
  const inventory=Object.entries(selected.groups).filter(([,items])=>items.length).map(([key,items])=>
    section(makingInputGroups[key],list(items.map(item=>item.title+' · '+item.files.map(id=>names.get(id)).filter(Boolean).join('、')))))
  const details=blank?{blocks:['本次没有 AI 方案，请按任务说明和素材完成。'],checks:[]} : writeTypeDetails(add,record,names,mode)
  if (tools.length) details.blocks.push(section('外部使用的工具与步骤',tools.join('\n\n')))
  const sections=[
    ['01-启动提示词.md',launch],
    ['02-任务说明.md',[section(artifact.title,making.brief),
      section('需求卡',list(Object.entries(known).map(([key,item])=>(makingNeedFields[format][key]??key)+'：'+item.value))),
      section('待确认问题',list(openQuestions)||'暂无记录')].join('\n\n')],
    ['03-制作方案.md',[...details.blocks,...inventory].join('\n\n')],
    ['04-规则与验收.md',[...selected.groups.rules.map(item=>section(item.title,item.text)),
      ...(prefs?.rules??[]).filter(rule=>rule.status==='active').map(rule=>section(rule.name,rule.rule)),
      section('逐条自检',list([...details.checks,'遵照任务说明及平台要求','事实只来自标为事实资料的内容','必须使用的素材原样交付'])),
      section('自检报告','每项写明是否通过、核对依据及待确认的问题。')].join('\n\n')],
    ['05-交付与回传.md',[section('交付文件',list(deliverables.map(file=>file.name+'（'+file.format+'）'))),
      section('回传成品','回到工作台的本次创作，打开成品后选择「回传成品」，上传成品文件或填写在线地址。')].join('\n\n')]
  ]
  add('00-先读我.md',['# '+artifact.title+' · '+label+'接管包',
    '1. 解压后按 00–05 阅读；对话工具可上传合并版和必要的图片。',
    '2. 复制对应版本的启动提示词，按用料表和方案完成。',
    '3. 逐条核对验收项，按制作编号命名后回到工作台回传。',intro,...notices].filter(Boolean).join('\n\n'),'先读我')
  for (const [path,content] of sections) add(path,content,'说明')
  add('全部内容合并版.md',[...sections.map(([,content])=>content),...cards].join('\n\n---\n\n'),'合并版')
  add('manifest.json',Buffer.from(json({...info,title:packageText(info.title),openQuestions:openQuestions.map(packageText),
    links:links.map(link=>({...link,note:packageText(link.note)})),files:entries.map(entry=>({path:entry.name,role:entry.role,
      materialId:entry.materialId,materialVersion:entry.materialVersion,bytes:entry.bytes.length,
      sha256:createHash('sha256').update(entry.bytes).digest('hex')}))})),'清单')
  const zip=writeZip(entries)
  if (zip.length>maxBytes) {
    if (files.some(file=>!file.required && names.has(file.id)))
      return assemble(pool,actor,record,mode,capacity+zip.length-maxBytes+4096)
    throw tooLarge()
  }
  return {launch:packageText(launch),entries,zip,filename:cleanFilename(artifact.title)+'-'+label+'-接管包.zip'}
}

async function legacyPackage(pool,actor,{artifact,making,format,selected}) {
  const entries=[], names=new Map(), plan=making.plan
  if (selected.files.reduce((total,file)=>total+file.size,0)>maxBytes) throw failure(422,'接管包超过 96 MB')
  for (const [index,file] of selected.files.entries()) {
    const name='附件/'+numbered(index,3)+'-'+cleanFilename(file.name)
    const {bytes}=await readFileBytes(pool,actor.teamId,file.id,{maxBytes})
    names.set(file.id,name)
    entries.push({name,bytes})
  }
  const launch='请按已确认的旧制作方案和素材清单完成'+productFormats[format].label+'。'
  for (const [name,body] of [['00-启动提示词.txt',launch],['01-制作方案.md',[
    plan.main,plan.extra,...(plan.entries??[]).map(item=>section(item.title,item.content+'\n\n'+list(item.assets.map(id=>names.get(id)))))
  ].filter(Boolean).join('\n\n')],['02-素材与文件.md',selected.references.map(item=>materialCard(item,names)).join('\n\n')]])
    entries.push({name,bytes:Buffer.from(packageText(body))})
  const zip=writeZip(entries)
  if (zip.length>maxBytes) throw failure(422,'接管包超过 96 MB')
  return {launch,entries,zip,filename:cleanFilename(artifact.title)+'-接管包.zip'}
}

export function registerMakingPackages(app,pool) {
  async function get(req,mode) {
    const record=await transaction(pool,req,false,(tx,actor)=>packageRecord(tx,actor,req.params.id,mode))
    return record.legacy ? legacyPackage(pool,req.actor,record) : assemble(pool,req.actor,record,mode)
  }
  async function download(req,reply,mode) {
    if (!usesDirectStorage()) {
      const value=await get(req,mode)
      return reply.header('cache-control','private, no-store')
        .header('content-disposition',downloadDisposition(value.filename,'team-media-desk.zip'))
        .type('application/zip').send(value.zip)
    }
    const {actor}=req
    let id=req.query.prepared
    if (id) {
      await transaction(pool,req,false,(tx,actor)=>packageRecord(tx,actor,req.params.id,mode))
    } else {
      const value=await get(req,mode)
      id=await storeTemporaryPackage(pool,actor,req.params.id,mode,value,AbortSignal.timeout(45000))
    }
    const {rows:[row]}=await pool.query('SELECT object_key,name FROM desk_package_downloads WHERE id=$1 AND team_id=$2 '+
      'AND owner_id=$3 AND making_id=$4 AND mode=$5 AND ready AND expires_at>clock_timestamp()',
      [id,actor.teamId,actor.id,req.params.id,mode])
    if (!row) throw failure(404,'接管包不存在或已过期，请重新准备')
    const store=directStorage()
    try {return await redirectObject(reply,store,row.object_key,row.name,'application/zip','team-media-desk.zip')}
    finally {store.s3.destroy()}
  }
  app.post(prefix+'/package-prepare',async(req,reply)=>{
    if (!usesDirectStorage()) return {mode:'local'}
    const mode=req.body?.mode
    if (!['external','editor','image'].includes(mode)) throw failure(422,'接管包类型无效')
    const accepted=await startOperation(pool,req,'making-package',{kind:'making',id:req.params.id},1,
      async({signal})=>{
        const value=await get(req,mode)
        signal.throwIfAborted()
        return {prepared:await storeTemporaryPackage(pool,req.actor,req.params.id,mode,value,signal)}
      },undefined,(tx,actor)=>ownMaking(tx,actor,req.params.id).then(()=>undefined))
    return reply.code(202).send(accepted)
  })
  app.get(prefix+'/package-info',async req=>{
    const value=await get(req,'external')
    return {launch:value.launch,files:value.entries.map(entry=>entry.name)}
  })
  app.get(prefix+'/package',(req,reply)=>download(req,reply,req.query.mode==='editor'?'editor':'external'))
  app.post(prefix+'/image-package',(req,reply)=>download(req,reply,'image'))
  app.post(prefix+'/package-received',req=>transaction(pool,req,true,async(tx,actor)=>{
    const {artifact,making,format}=await ownMaking(tx,actor,req.params.id,true)
    if (making.package_received_at && ['package','done'].includes(making.stage)) return viewMaking(making,artifact)
    checkMakingVersion(making,req.body?.version)
    const next=transition(making,'package-received',{format})
    const {rows:[saved]}=await tx.query("UPDATE desk_makings SET package_received_at=now(),link_prompt=$3,"+
      "version=version+1,updated_at=now() WHERE team_id=$1 AND id=$2 RETURNING *",[actor.teamId,making.id,next.link_prompt])
    return viewMaking(saved,artifact)
  }))
}
