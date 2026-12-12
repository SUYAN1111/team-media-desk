import { makingInputGroups } from '../src/making-formats.js'
import { materialCategory, materialUrl } from '../src/material-library.js'
import { failure } from './auth.ts'
import { find, storedWrite, transaction } from './core.ts'
import { canUseFile } from './files.ts'
import { isModelFailure, personalModel } from './personal-model.ts'
import { canReadMaterialVersion } from './visibility.ts'
import { checkMakingVersion, ownMaking, transition, viewMaking } from './making-flow.ts'
import { modelPlanPart, planFields, planPart, planParts } from './making-plan-shape.ts'
import { inspectMaterialFiles, materialImages } from './material-evidence.ts'
import { startOperation } from './operations.ts'
import { runTask } from './task-runner.ts'
import { tiers } from '../src/capability-rules.js'
const prefix = '/v1/teams/:teamId/makings'
const clip = (value: unknown, max: number) => typeof value === 'string' ? value.slice(0, max) : ''
const fileId = (value: any) => typeof value === 'string' ? value : value?.id
const groupByRole = { 'required-image':'required', 'image-reference':'appearance', attachment:'delivery',
  reference:'facts',template:'templates',instruction:'rules' }

function writingRequirement(item, model=false) {
  const fields=item.data?.card?.fields ?? {}
  switch (item.kind) {
    case 'prompt': return item.body
    case 'experience': return [model?clip(item.body,2400):item.body,fields.why,fields.limits].filter(Boolean).join('\n')
    case 'workflow': return JSON.stringify({inputs:fields.inputs,steps:fields.steps,decisions:fields.decisions,delivery:fields.delivery})
    case 'skill': return fields.callable==='work' && fields.skillBody
      ? 'Skill：'+item.title+'\n'+fields.skillBody
      : [fields.runtime,fields.io,fields.steps,item.body].filter(Boolean).join('\n')
    case 'plugin': return [fields.step,fields.start,item.body].filter(Boolean).join('\n')
    default: return item.body
  }
}


export async function selectedInputs(tx: any, actor: any, artifact: any, making: any, options: { allowMissing?: boolean, delivery?: boolean } = {}) {
  const files = new Map<string, any>()
  const refs = []
  const groups = Object.fromEntries(Object.keys(makingInputGroups).map(key=>[key,[]]))
  const excluded = new Set(making.excluded_files || [])
  const roles = new Map<string, Set<string>>()
  function add(value: any, use: string) {
    const id = fileId(value)
    if (typeof id !== 'string' || excluded.has(id)) return
    if (!files.has(id)) files.set(id, typeof value === 'string' ? { id } : value)
    if (!roles.has(id)) roles.set(id, new Set())
    roles.get(id)!.add(use)
  }
  for (const file of making.files ?? []) {
    add(file, '任务附件')
    groups.task.push({title:file.name,files:[file.id]})
  }
  for (const ref of artifact.data.materials ?? []) {
    const material = await find(tx, actor, 'material', ref.id, { history: true })
    const { rows: [snapshot] } = await tx.query(
      'SELECT snapshot FROM desk_versions WHERE team_id=$1 AND id=$2 AND version=$3',
      [actor.teamId, ref.id, ref.version]
    )
    const item = snapshot?.snapshot
    if (!item || item.data?.card?.state === 'draft' || !canReadMaterialVersion(actor, material, item))
      throw failure(404, '选中的素材版本不可用')
    for (const file of item.data?.attachments || []) add(file, ref.usage)
    const entry = { id: ref.id, version: ref.version, kind: materialCategory(item.kind), usage: ref.usage, title: item.title,
      body: item.body,
      instructions: item.data?.trial,
      entry: materialUrl(item.data?.materialUrl || item.data?.source?.url || item.data?.source?.image),
      fields:item.data?.card?.fields ?? {}, notFor:item.data?.card?.notFor ?? '',
      files: (item.data?.attachments || []).map(fileId).filter(id => id && !excluded.has(id)) }
    refs.push(entry)
    const group = groupByRole[ref.usage]
    if (!group) continue
    const {fields} = entry
    const content = group==='rules' ? writingRequirement({...item,kind:entry.kind})
      : group==='facts' ? item.body
        : group==='appearance' ? fields.description
          : group==='templates' ? [fields.structure,fields.replaceSlots].filter(Boolean).join('\n') : ''
    groups[group].push({id:entry.id,version:entry.version,title:entry.title,kind:entry.kind,files:entry.files,
      text:content ?? '', entry:entry.entry, ...(group==='templates' && {linkOnly:fields.linkOnly===true})})
  }
  const ids = [...files.keys()]
  const { rows } = await tx.query(
    'SELECT id,name,mime AS type,size FROM desk_files WHERE team_id=$1 AND state=\'ready\' AND id=ANY($2::text[])',
    [actor.teamId, ids]
  )
  const metadata = new Map(rows.map(row => [row.id, { ...row, size: Number(row.size) }]))
  const selected = [], missing = []
  for (const id of ids) {
    const file = metadata.get(id)
    if (!file || !await canUseFile(tx, actor.teamId, actor.id, id)) {
      const name = files.get(id).name || id
      if (!options.allowMissing) throw failure(422, '无法读取文件「' + name + '」。请补传或调整本次用料。')
      missing.push({ id, name })
      continue
    }
    selected.push({ ...file, roles: [...roles.get(id)!] })
  }
  const facts = making.need?.known?.facts?.value
  if (facts) groups.facts.unshift({title:'成员填写的事实资料',text:facts,files:[]})
  return { files: selected, missing, references: refs, groups }
}

export async function planContext(pool, actor, making, artifact, selected, signal, {vision=false}={}) {
  const subject = {kind:'making',id:artifact.id}
  const evidence = []
  function add(label, text, source) {
    const id = 'E' + (evidence.length+1)
    evidence.push({id,label,text,source})
    return id
  }
  add('需求卡',JSON.stringify({title:artifact.title,brief:making.brief,known:making.need?.known}),subject)
  const inspected = await inspectMaterialFiles(pool,actor,selected.files.filter(file =>
    selected.groups.templates.some(item=>item.files.includes(file.id)) ||
    selected.groups.facts.some(item=>item.files.includes(file.id)) ||
    (file.roles.includes('任务附件') && /\.pptx$/i.test(file.name))),signal)
  const fileDetails=new Map(inspected.map(file=>[file.id,file]))
  const layouts = new Set(inspected.flatMap(file=>file.specs.layouts?.map(layout=>layout.name) ?? []))
  add('用料表',JSON.stringify({files:selected.files,groups:Object.fromEntries(Object.entries(selected.groups)
    .map(([key,items])=>[key,items.map(({text,...item})=>item)])),layouts:[...layouts]}),subject)
  const factIds=new Set(), rules=[]
  for (const item of selected.groups.facts) {
    const texts=[item.id?clip(item.text,2400):item.text,...item.files.map(id=>fileDetails.get(id)?.text)].filter(Boolean)
    if (texts.length) factIds.add(add(item.title,texts.join('\n'),item.id
      ? {kind:'material',id:item.id,version:item.version,field:'facts'}
      : {...subject,field:'need.facts'}))
  }
  for (const item of selected.groups.rules) {
    if (!item.text) continue
    const ref=selected.references.find(ref=>ref.id===item.id)
    const text=item.kind==='experience'
      ? writingRequirement({kind:ref.kind,body:ref.body,data:{card:{fields:ref.fields}}},true)
      : ['prompt','skill'].includes(item.kind)?item.text:clip(item.text,2400)
    const id = add(item.title,text,{kind:'material',id:item.id,version:item.version,field:'writing'})
    if (item.kind==='experience') rules.push({id,title:item.title})
  }
  for (const key of ['appearance','templates'])
    for (const item of selected.groups[key])
      if (item.text) add(item.title,item.text,{kind:'material',id:item.id,version:item.version,field:key})
  const {rows:[pref]}=await pool.query('SELECT data FROM desk_preferences WHERE team_id=$1 AND user_id=$2',[actor.teamId,actor.id])
  for (const item of pref?.data?.rules ?? []) {
    if (item.status!=='active' || !item.rule) continue
    const id=add(item.name,item.rule,{...subject,field:'personal-writing-rule'})
    rules.push({id,title:item.name})
  }
  if (pref?.data?.styleId) {
    try {
      const style=await find(pool,actor,'style',pref.data.styleId)
      const id=add(style.title,JSON.stringify({summary:style.body,data:style.data}),
        {kind:'style',id:style.id,version:style.version})
      rules.push({id,title:style.title})
    } catch (error) {
      if (![403,404].includes(error.statusCode)) throw error
    }
  }
  const references = new Map(selected.files.map(file=>[file.id,new Set(file.roles)]))
  const refImages=selected.files.filter(file=>file.type.startsWith('image/') && file.roles.includes('image-reference'))
  const notices=[], images=[]
  if (vision && refImages.length) {
    const model=await personalModel(pool,actor).catch(error=>{
      if (!isModelFailure(error)) throw error
      return {capabilities:{vision:false}}
    })
    const result=await materialImages(pool,actor,refImages.slice(0,4).map(file=>file.id),model,signal)
    images.push(...result.images)
    for (const file of refImages.slice(result.images.length))
      notices.push(file.name+'：这张参考图这次用不上')
  }
  return {subject,evidence,images,notices,context:{factIds,rules,references,layouts,
    files:new Set(selected.files.map(file=>file.id)),
    tools:new Map(selected.references.map(item=>[item.id,item]))}}
}

function slideCount(making) {
  const value=making.need?.known?.pages?.value ?? making.brief.match(/(\d+)\s*页/u)?.[1]
  const pages=Number(String(value??'').match(/\d+/)?.[0])
  if (Number.isFinite(pages) && (pages<1 || pages>60)) throw failure(422,'PPT 页数需为 1 至 60')
  return Number.isSafeInteger(pages) ? pages : undefined
}

function preparedPlan(format,making,plan,context) {
  const checked=planFields(format,plan,context)
  if (checked.t7 && slideCount(making) && checked.t7.slides.length!==slideCount(making))
    throw failure(422,'逐页方案的页数与需求不一致')
  if (format==='post' && (!checked.t5.images?.length || checked.t5.images.length!==checked.t6.images.length))
    throw failure(422,'请逐张填写图文帖子的配图位置')
  return checked
}

async function savePlan(tx,actor,artifact,making,format,plan,runIds) {
  const next=transition(making,'plan',{format})
  const changed = !equalJson(plan,making.plan)
  const {rows:[saved]}=await tx.query(
    "UPDATE desk_makings SET plan=$3::jsonb,status='review',stage=$4,plan_version=$5,plan_confirmed_version=$6," +
    "run_ids=$7::jsonb,problem='',preparing_until=NULL,version=version+1,updated_at=now() WHERE team_id=$1 AND id=$2 RETURNING *",
    [actor.teamId,artifact.id,JSON.stringify(plan),changed?next.stage:making.stage,
      changed?next.plan_version:making.plan_version,changed?null:making.plan_confirmed_version,JSON.stringify(runIds)])
  return viewMaking(saved,artifact)
}

function equalJson(left,right) {
  if (left===right) return true
  if (!left || !right || typeof left!=='object' || typeof right!=='object' || Array.isArray(left)!==Array.isArray(right)) return false
  return Object.keys(left).length===Object.keys(right).length &&
    Object.keys(left).every(key=>Object.hasOwn(right,key) && equalJson(left[key],right[key]))
}

export function registerMakingPlans(app, pool) {
  app.get(prefix + '/:id/inputs', req => transaction(pool, req, false, async (tx, actor) => {
    const { artifact, making } = await ownMaking(tx, actor, req.params.id)
    return selectedInputs(tx, actor, artifact, making, { allowMissing: true })
  }))

  app.post(prefix + '/:id/prepare', async (req, reply) => {
    if (req.body?.instruction!==undefined && (typeof req.body.instruction!=='string' || req.body.instruction.length>6000))
      throw failure(422,'调整说明不能超过 6000 字')
    if (req.headers['idempotency-key']) {
      const replay=await storedWrite(pool,req)
      if (replay) return reply.code(202).send(replay)
    }
    const preview=await transaction(pool,req,false,(tx,actor)=>ownMaking(tx,actor,req.params.id))
    if (!preview.artifact.data.making?.entry) throw failure(409,'旧制作不再支持修改')
    const calls=preview.format==='slides'?slideCount(preview.making)??1:planParts[preview.format].length
    const tier=preview.format==='image'?tiers.medium:tiers.large
    const subject={kind:'making',id:req.params.id}
    let reserved
    const operation=await startOperation(pool,req,'making-plan',subject,calls*2,async ({signal,operationId,commit})=>{
      const {actor,artifact,making,format,selected}=reserved
      const input=await planContext(pool,actor,making,artifact,selected,signal,{vision:planParts[format].includes('t6')})
      const plan={format}, runIds={...making.run_ids}
      const pages=format==='slides' ? slideCount(making) : undefined
      for (const part of planParts[format]) {
        const card=part.toUpperCase()
        const result=await runTask(pool,actor,card,part==='t5'?'plan':'main',{
          operationId,signal,subject,evidence:input.evidence,images:part==='t6'?input.images:[],
          payload:{format,pages,previousPlan:making.plan,revision:clip(req.body?.instruction,6000),
            copy:plan.t5,notices:input.notices,experience:input.context.rules},
          validate:(raw,{payload})=>{
            const value=modelPlanPart(part,raw,input.context)
            return {ok:planPart(part,value,{...input.context,section:payload.section}) &&
            (part!=='t7' || !pages || payload.section || value.slides.length===pages) &&
            (part!=='t5' || format!=='post' || value.images?.length>0) &&
            (part!=='t6' || format!=='post' || value.images.length===plan.t5.images.length),value}}
        })
        plan[part]=part==='t6' && input.notices.length ? {...result.value,notices:input.notices} : result.value
        runIds[card]=[...(runIds[card]??[]),...(result.run.parts??[result.run.id])]
      }
      const checked=preparedPlan(format,making,plan,input.context)
      commit(async (tx,current)=>{
        const latest=await ownMaking(tx,current,artifact.id,true)
        checkMakingVersion(latest.making,making.version)
        return savePlan(tx,current,latest.artifact,latest.making,format,checked,runIds)
      })
      return null
    },tier,async(tx,actor)=>{
      const record=await ownMaking(tx,actor,req.params.id,true)
      checkMakingVersion(record.making,req.body?.version)
      transition(record.making,'plan',{format:record.format})
      if (record.format==='slides') slideCount(record.making)
      const active=await tx.query(
        "SELECT 1 FROM desk_operations WHERE team_id=$1 AND owner_id=$2 AND subject_kind='making' AND subject_id=$3 " +
        "AND kind='making-plan' AND status='running' AND lease_until>now() AND deadline>now()",
        [actor.teamId,actor.id,record.artifact.id])
      if (active.rowCount) throw failure(409,'已在准备，请等待本次结果')
      reserved={actor,...record,selected:await selectedInputs(tx,actor,record.artifact,record.making)}
    })
    return reply.code(202).send(operation)
  })

  app.patch(prefix + '/:id/plan', req => updatePlan(req,false))
  app.post(prefix + '/:id/confirm-plan', req => updatePlan(req,true))

  async function updatePlan(req,confirm) {
    if (req.headers['idempotency-key']) {
      const replay=await storedWrite(pool,req)
      if (replay) return replay
    }
    const record=await transaction(pool,req,false,async(tx,actor)=>{
      const latest=await ownMaking(tx,actor,req.params.id)
      if (!latest.artifact.data.making?.entry) throw failure(409,'旧制作不再支持修改')
      checkMakingVersion(latest.making,req.body?.version)
      transition(latest.making,confirm?'confirm':'plan',{format:latest.format})
      return {...latest,selected:await selectedInputs(tx,actor,latest.artifact,latest.making)}
    })
    const {context}=await planContext(pool,req.actor,record.making,record.artifact,record.selected,AbortSignal.timeout(30000))
    const plan=preparedPlan(record.format,record.making,confirm?record.making.plan:req.body?.plan,context)
    return transaction(pool,req,true,async(tx,actor)=>{
      const {artifact,making,format}=await ownMaking(tx,actor,req.params.id,true)
      checkMakingVersion(making,record.making.version)
      if (!confirm) return savePlan(tx,actor,artifact,making,format,plan,making.run_ids)
      const next=transition(making,'confirm',{format})
      const {rows:[saved]}=await tx.query(
        "UPDATE desk_makings SET stage=$3,status='ready',plan_confirmed_version=$4,version=version+1,"+
        "updated_at=now() WHERE team_id=$1 AND id=$2 RETURNING *",
        [actor.teamId,artifact.id,next.stage,next.plan_confirmed_version])
      return viewMaking(saved,artifact)
    })
  }
}
