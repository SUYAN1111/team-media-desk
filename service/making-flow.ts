import { randomUUID } from 'node:crypto'
import { allowedUsages, limits, needsPackage, productFormats, progressOf, tiers } from '../src/capability-rules.js'
import { makingNeedFields } from '../src/making-formats.js'
import { editableTemplateFile, materialCategory, materialLink } from '../src/material-library.js'
import { quoteIn } from '../src/ai-tasks/common.js'
import { failure } from './auth.ts'
import { find, recordMaterialUses, storedWrite, transaction, writeCoreVersion } from './core.ts'
import { canUseFile, ownReadyFiles, readFileBytes } from './files.ts'
import { startOperation } from './operations.ts'
import { runTask } from './task-runner.ts'
import { recommendCandidates } from './rankings.ts'
import { capabilitySetting } from './team-settings.ts'
import { isModelFailure } from './personal-model.ts'
import { canReadMaterialVersion } from './visibility.ts'

const prefix = '/v1/teams/:teamId/makings'
const fileId=(file:any)=>typeof file==='string'?file:file?.id

export function requiredText(value: unknown, name: string, limit: number) {
  if (typeof value !== 'string' || !value.trim() || value.length > limit)
    throw failure(422, name + '不能为空且最多 ' + limit + ' 字')
  return value
}

export async function taskFiles(tx: any, actor: any, input: any) {
  if (input === undefined) return []
  if (!Array.isArray(input) || input.length > 24) throw failure(422, '每次最多使用 24 个任务附件')
  const ids = [...new Set(input.map(fileId))]
  if (ids.some(id => typeof id !== 'string' || !id || id.length > 200)) throw failure(422, '附件编号无效')
  return ownReadyFiles(tx, actor, ids, '部分任务附件未上传完成或不属于本人')
}

export async function makingIdea(tx,actor,input) {
  if (input===undefined) return null
  if (typeof input?.id!=='string' || !Number.isSafeInteger(input.version)) throw failure(422,'请选择灵感版本')
  const row=await find(tx,actor,'idea',input.id)
  if (row.version===input.version) return {id:row.id,version:row.version,authorId:row.author_id,rootId:row.data.rootIdeaId??row.id}
  const {rows:[saved]}=await tx.query('SELECT snapshot FROM desk_versions WHERE team_id=$1 AND id=$2 AND version=$3',
    [actor.teamId,row.id,input.version])
  if (!saved) throw failure(409,'灵感版本不可用，请重新打开')
  return {id:row.id,version:input.version,authorId:row.author_id,rootId:saved.snapshot.data.rootIdeaId??row.id}
}

export function transition(row, event, { format, packageReason = row.package_reason ?? [] } = {}) {
  const internal = Boolean(productFormats[format]?.inDesk)
  const requiresPackage = !internal || (row.entry === 'ai' && packageReason.length > 0)
  const { stage, entry } = row
  switch (event) {
    case 'materials':
      if (stage === 'materials')
        return { stage:entry === 'ai' ? 'plan' : requiresPackage ? 'package' : 'editing' }
      if (stage === 'plan') return { stage, plan_confirmed_version:null }
      if (stage === 'editing' && entry === 'blank' && internal) return { stage }
      break
    case 'plan':
      if (entry === 'ai' && (stage === 'plan' || stage === 'package' && !row.package_received_at))
        return { stage:'plan', plan_version:row.plan_version + 1, plan_confirmed_version:null }
      break
    case 'confirm':
      if (entry === 'ai' && stage === 'plan' && row.plan && row.plan_version > 0)
        return { stage:requiresPackage ? 'package' : 'plan', plan_confirmed_version:row.plan_version }
      break
    case 'generate':
      if (entry === 'blank') throw failure(409, '空白开始不调用 AI')
      if (stage === 'plan' && !requiresPackage && confirmedPlan(row)) return {stage:'generating'}
      break
    case 'generated':
      if (stage === 'generating') return {stage:'editing',link_prompt:'pending'}
      break
    case 'generation-failed':
      if (stage === 'generating') return {stage:'plan'}
      break
    case 'package-received':
      if (stage === 'package') return row.package_received_at ? {} : {link_prompt:'pending'}
      break
    case 'prepare-return':
      if (stage === 'editing' && entry === 'blank' && row.link_prompt === 'none') return {link_prompt:'pending'}
      if (stage === 'editing') return {}
      break
    case 'link-prompt-shown':
      if (stage === 'editing' || stage === 'package') return row.link_prompt === 'pending' ? {link_prompt:'shown'} : {}
      break
    case 'returned':
      if ((stage === 'editing' || stage === 'package') && row.link_prompt === 'shown')
        return {stage:'done'}
      break
  }
  throw failure(409, '当前创作阶段无法执行此操作')
}

export function confirmedPlan(making) {
  return making.plan_version > 0 && making.plan_confirmed_version === making.plan_version
}

export async function ownMaking(tx, actor, id, lock = false) {
  const artifact = await find(tx, actor, 'artifact', id, { lock })
  if (artifact.author_id !== actor.id) throw failure(403, '制作过程仅本人可见')
  const { rows: [making] } = await tx.query(
    'SELECT * FROM desk_makings WHERE team_id=$1 AND id=$2 AND author_id=$3' + (lock ? ' FOR UPDATE' : ''),
    [actor.teamId, id, actor.id]
  )
  if (!making) throw failure(404, '制作记录不可用')
  if (lock && !artifact.data.making?.entry) throw failure(409, '旧制作不再支持修改')
  return { artifact, making, format: artifact.data.making.format }
}

export function checkMakingVersion(making, version) {
  if (!Number.isSafeInteger(version) || version !== making.version) throw failure(409, '制作已更新，请重新读取')
}

export function viewMaking(making, artifact) {
  return {
    id:making.id, title:artifact.title, brief:making.brief, files:making.files, plan:making.plan,
    version:making.version, problem:making.problem, status:making.status,
    format:artifact.data.making.format, materials:artifact.data.materials ?? [],
    entry:making.entry, stage:making.stage, progress:progressOf(making.stage), draftId:making.draft_id,
    packageReason:making.package_reason ?? [], planVersion:making.plan_version, planConfirmedVersion:making.plan_confirmed_version,
    need:making.need, idea:making.idea, linkPrompt:making.link_prompt, packageReceivedAt:making.package_received_at,
    updatedAt:making.updated_at, legacy:!artifact.data.making.entry
  }
}

export async function selectedMaterialVersions(tx,actor,refs,{history=false,lockFiles=false}={}) {
  if (!Array.isArray(refs) || refs.length>30) throw failure(422,'每次最多选用 30 条素材')
  const unique=new Map()
  for (const ref of refs) {
    if (typeof ref?.id!=='string' || !ref.id || !Number.isSafeInteger(ref.version) || ref.version < 1 ||
        typeof ref.usage!=='string') throw failure(422,'请选择素材版本和用法')
    const before=unique.get(ref.id)
    if (before && (before.usage!==ref.usage || before.version!==ref.version))
      throw failure(422,'同一素材只能选择一种版本和用途')
    unique.set(ref.id,ref)
  }
  const chosen=[]
  for (const ref of unique.values()) {
    const record=await find(tx,actor,'material',ref.id,{history})
    if (record.archived_at && !history) throw failure(404,'这条素材已下架')
    const {rows:[saved]}=await tx.query('SELECT snapshot FROM desk_versions WHERE team_id=$1 AND id=$2 AND version=$3',
      [actor.teamId,ref.id,ref.version])
    const item=saved?.snapshot
    if (!item || item.data?.card?.state==='draft' || !canReadMaterialVersion(actor,record,item))
      throw failure(404,'所选素材版本不可用')
    const files=item.data?.attachments ?? [], kind=materialCategory(item.kind)
    const usages=allowedUsages(kind,files)
    if (!usages.includes(ref.usage)) throw failure(422,'这条素材不支持所选用法')
    chosen.push({ref:{id:ref.id,version:ref.version,usage:ref.usage,usages,title:item.title,authorId:record.author_id},
      item:{...item,kind}})
  }
  if (lockFiles) {
    const files=chosen.flatMap(({item})=>(item.data?.attachments??[]).map(file=>typeof file==='string'?file:file.id))
    for (const id of [...new Set(files)].sort())
      if (!await canUseFile(tx,actor.teamId,actor.id,id,{lock:true,materialReference:true}))
        throw failure(403,'素材附件不可用')
  }
  return chosen
}

function templateSelected(files, picked) {
  return files.some(file=>/\.(pptx?|potx?|odp)$/i.test(file.name)) || picked.some(({ref,item})=>
    ref.usage==='template' && (editableTemplateFile(item.data?.attachments ?? []) || materialLink(item.data?.materialUrl)))
}

async function savePickedMaterials(tx,actor,artifact,making,format,input) {
  checkMakingVersion(making,input?.version)
  const next=transition(making,'materials',{format})
  const picked=await selectedMaterialVersions(tx,actor,input.materials ?? [],{lockFiles:true})
  if (making.requires_template && !templateSelected(making.files,picked))
    throw failure(422,'本次明确需要可编辑模板，请上传或选择模板素材')
  const reasons=needsPackage(format,picked.map(({item})=>item))
  const external=new Map(reasons.map(reason=>[reason.materialId,reason.reason]))
  const materials=picked.map(({ref})=>({...ref,...(external.has(ref.id) && {external:external.get(ref.id)})}))
  const packageReason=making.entry==='ai' ? reasons : []
  if (input.recommendationId !== undefined) {
    if (typeof input.recommendationId!=='string' || making.entry==='blank')
      throw failure(422,'推荐记录不可用')
    const written=await tx.query(
      "UPDATE desk_recommendations SET chosen=$4::jsonb,chosen_at=coalesce(chosen_at,now()) " +
      "WHERE team_id=$1 AND artifact_id=$2 AND id=$3",
      [actor.teamId,artifact.id,input.recommendationId,JSON.stringify(materials.map(({id,version,usage})=>({id,version,usage})))])
    if (!written.rowCount) throw failure(422,'推荐记录不可用')
  }
  const {rows:[updated]}=await tx.query(
    "UPDATE desk_records SET data=jsonb_set(data,'{materials}',$3::jsonb),version=version+1,modified_at=now() " +
    "WHERE team_id=$1 AND id=$2 RETURNING *",[actor.teamId,artifact.id,JSON.stringify(materials)])
  await writeCoreVersion(tx,updated)
  let draftVersion
  if (making.draft_id) {
    const draft=await find(tx,actor,'draft',making.draft_id,{lock:true})
    if (input.draftVersion!==undefined && input.draftVersion!==draft.version)
      throw failure(409,'草稿已有新版本，请重新读取')
    const {rows:[savedDraft]}=await tx.query(
      "UPDATE desk_records SET data=jsonb_set(data,'{materials}',$3::jsonb),version=version+1,modified_at=now() " +
      "WHERE team_id=$1 AND id=$2 RETURNING *",[actor.teamId,draft.id,JSON.stringify(materials)])
    await writeCoreVersion(tx,savedDraft)
    draftVersion=savedDraft.version
  }
  await recordMaterialUses(tx,actor,artifact.id,materials.map(ref=>ref.id))
  const {rows:[flow]}=await tx.query(
    "UPDATE desk_makings SET stage=$3,package_reason=$4::jsonb,plan_confirmed_version=$5," +
    "version=version+1,updated_at=now() WHERE team_id=$1 AND id=$2 RETURNING *",
    [actor.teamId,making.id,next.stage,JSON.stringify(packageReason),
      Object.hasOwn(next,'plan_confirmed_version')?next.plan_confirmed_version:making.plan_confirmed_version])
  return {...viewMaking(flow,updated),...(draftVersion!==undefined && {draftVersion})}
}

function validateNeed(output, sources) {
  const { format, alternatives, known, missing } = output
  if (!Array.isArray(alternatives) || alternatives.length > 2 ||
      alternatives.length !== new Set(alternatives).size ||
      alternatives.some(key => !Object.hasOwn(productFormats,key))) return { ok:false }
  const definite = typeof format === 'string' && Object.hasOwn(productFormats,format)
  if (!definite && ((format !== '' && format !== null) || alternatives.length !== 2)) return { ok:false }
  const fields = new Set([...(definite ? [format] : alternatives)].flatMap(key=>Object.keys(makingNeedFields[key])))
  if (!known || typeof known !== 'object' || Array.isArray(known) || !Array.isArray(missing)) return {ok:false}
  // A known item that is not a literal quote of the request or attachment is treated as unknown, not as a failed run.
  const quoted = Object.entries(known).filter(([key,item]:[string,any])=>fields.has(key) &&
    typeof item?.value === 'string' && [item.evidence].flat().some(ref=> {
      const id = typeof ref === 'string' ? ref.replace(/^\[(E\d+)\]$/,'$1') : ref?.id
      return sources.some(source=>['E1','E2'].includes(id) && source.id===id && quoteIn(source.text,item.value))
    }))
  const questions = missing.filter(item=>fields.has(item?.item) && typeof item.question==='string' &&
    item.question.trim() && item.question.length<=500).slice(0,3)
  return {ok:true,value:{format:definite?format:'',alternatives,known:Object.fromEntries(quoted),missing:questions}}
}

export async function makingNeed(tx, actor, raw, format, entry) {
  if (entry === 'blank' || raw === undefined) return { need:null, runIds:{} }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw failure(422,'需要有效的需求卡')
  const fields = makingNeedFields[format]
  const known = {}
  for (const [key,item] of Object.entries(raw.known ?? {}) as [string,any][]) {
    if (!Object.hasOwn(fields,key) || typeof item?.value !== 'string' || item.value.length > 24000)
      throw failure(422,'需求卡字段无效')
    known[key] = { value:item.value }
  }
  if (raw.runId !== undefined) {
    const { rows } = await tx.query(
      "SELECT 1 FROM desk_ai_runs WHERE team_id=$1 AND actor_id=$2 AND id=$3 AND card_id='T3' AND status='ok'",
      [actor.teamId,actor.id,raw.runId])
    if (!rows.length) throw failure(422,'需求卡运行记录不可用')
  }
  const missing=raw.missing??[]
  if (!Array.isArray(missing) || missing.length>3 || missing.some(item=>
    !Object.hasOwn(fields,item?.item) || typeof item.question!=='string' || item.question.length>500))
    throw failure(422,'需求卡的待确认问题格式无效')
  return { need:{format,known,missing:missing.filter(item=>!known[item.item]?.value).map(({item,question})=>({item,question})),
    ...(raw.runId && {runId:raw.runId})},runIds:raw.runId?{T3:[raw.runId]}:{} }
}

export function registerMakingFlow(app, pool) {
  app.post(prefix + '/need', async (req,reply) => {
    const replay = req.headers['idempotency-key'] && await storedWrite(pool,req)
    if (replay) return reply.code(202).send(replay)
    const actor = req.actor
    const brief = requiredText(req.body?.brief,'创作需求',24000)
    const {files,idea} = await transaction(pool,req,false,async(tx,current)=>({
      files:await taskFiles(tx,current,req.body?.files),idea:await makingIdea(tx,current,req.body?.idea)
    }))
    const operation = await startOperation(pool,req,'making-need',{kind:'making-need',id:''},2,
      async ({signal,operationId})=>{
        const attachments = []
        for (const file of files) {
          signal.throwIfAborted()
          const text = /^text\//.test(file.type) && file.size <= 64*1024
            ? (await readFileBytes(pool,actor.teamId,file.id,{maxBytes:64*1024})).bytes.toString('utf8') : ''
          attachments.push({name:file.name,type:file.type,text})
        }
        const evidence = [
          {id:'E1',label:'需求描述',text:brief,source:idea?{kind:'idea',id:idea.id,version:idea.version,field:'body'}:{kind:'making-need',field:'brief'}},
          {id:'E2',label:'任务附件',text:attachments.map(file=>file.name+' · '+file.type+'\n'+file.text).join('\n\n'),
            source:{kind:'making-need',field:'files'}},
          {id:'E3',label:'六类成品的必需信息',text:JSON.stringify(makingNeedFields),source:{kind:'making-rules'}}
        ]
        const {value,run} = await runTask(pool,actor,'T3','main',{
          evidence,signal,operationId,subject:idea?{kind:'idea',id:idea.id}:undefined,validate:raw=>validateNeed(raw,evidence)
        })
        return {...value,runId:run.id}
      },tiers.medium)
    return reply.code(202).send(operation)
  })
  app.post(prefix+'/:id/recommend',async (req,reply)=>{
    const replay = req.headers['idempotency-key'] && await storedWrite(pool,req)
    if (replay) return reply.code(202).send(replay)
    const actor=req.actor
    const {making,format}=await transaction(pool,req,false,(tx,current)=>ownMaking(tx,current,req.params.id))
    if (making.entry==='blank') throw failure(409,'空白开始不调用 AI')
    if (!['materials','plan'].includes(making.stage)) throw failure(409,'当前阶段无法推荐素材')
    checkMakingVersion(making,req.body?.version)
    const subject={kind:'making',id:making.id}
    const operation=await startOperation(pool,req,'making-recommend',subject,2,
      async ({signal,operationId,commit})=>{
        const [candidates,prefs]=await Promise.all([
          recommendCandidates(pool,actor,format,making.need,making.brief),
          capabilitySetting(pool,actor.teamId,'recommendPrefs')
        ])
        const byId=new Map(candidates.map(candidate=>[candidate.id,candidate]))
        const evidence=[
          {id:'E1',label:'需求卡',text:JSON.stringify({format,brief:making.brief,need:making.need}),source:subject},
          {id:'E2',label:'候选素材及允许用法',text:JSON.stringify(candidates),source:{kind:'material-recommendations',id:making.id}},
          {id:'E3',label:'团队推荐偏好',text:JSON.stringify(prefs.value),source:{kind:'team-setting',field:'recommendPrefs'}}
        ]
        let generated, degraded=false
        try {
          generated=await runTask(pool,actor,'T4','main',{
            evidence,signal,operationId,subject,validate(raw) {
              if (!Array.isArray(raw.items)) return {ok:false}
              // A recommendation for an unknown candidate or with a usage that candidate does not allow is dropped.
              const items=raw.items.filter((item,index)=>byId.get(item?.id)?.usages.includes(item.role) &&
                typeof item.reason==='string' && item.reason.trim() && item.reason.length<=900 &&
                raw.items.findIndex(other=>other?.id===item.id)===index).slice(0,limits.recommendMax)
              // Every suggestion unusable counts as a failed run, so the member sees the fallback notice.
              if (raw.items.length && !items.length) return {ok:false}
              return {ok:true,value:items.map(({id,role,reason})=>({id,role,reason}))}
            }
          })
        } catch (error) {
          signal.throwIfAborted()
          if (!isModelFailure(error)) throw error
          degraded=true
          const {rows:[failed]}=await pool.query('SELECT id,card_version FROM desk_ai_runs WHERE team_id=$1 ' +
            "AND actor_id=$2 AND operation_id=$3 AND card_id='T4' ORDER BY created_at DESC LIMIT 1",
            [actor.teamId,actor.id,operationId])
          generated={value:[],run:failed?{id:failed.id,cardVersion:failed.card_version}:null}
        }
        const {value:items,run}=generated
        const tryNew=items.some(item=>byId.get(item.id)?.newMaterial) ? []
          : candidates.filter(item=>item.newMaterial).slice(0,limits.coldStartSlots).map(item=>item.id)
        commit(async (tx,current)=>{
          const {making:latest}=await ownMaking(tx,current,making.id,true)
          checkMakingVersion(latest,making.version)
          const id=randomUUID()
          await tx.query(
            'INSERT INTO desk_recommendations(team_id,id,artifact_id,format,run_id,card_version,candidates,items,try_new) ' +
            'VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9::jsonb)',
            [current.teamId,id,making.id,format,run?.id??null,run?.cardVersion??null,JSON.stringify(candidates),JSON.stringify(items),JSON.stringify(tryNew)])
          if (run) {
            const runIds={...latest.run_ids,T4:[...(latest.run_ids?.T4 ?? []),run.id]}
            await tx.query('UPDATE desk_makings SET run_ids=$3::jsonb,updated_at=now() WHERE team_id=$1 AND id=$2',
              [current.teamId,making.id,JSON.stringify(runIds)])
          }
          return {id,items,tryNew,candidates,runId:run?.id??null,...(degraded && {degraded,
            message:'AI 推荐未完成，可以从程序筛选列表选择素材。'})}
        })
        return null
      },tiers.small)
    return reply.code(202).send(operation)
  })
  app.put(prefix+'/:id/materials',req=>transaction(pool,req,true,async (tx,actor)=>{
    const {artifact,making,format}=await ownMaking(tx,actor,req.params.id,true)
    return savePickedMaterials(tx,actor,artifact,making,format,req.body ?? {})
  }))
  app.get(prefix + '/mine', req => transaction(pool, req, false, async (tx, actor) => {
    const { rows } = await tx.query(
      "SELECT m.*,r.title,r.data,rec.id AS recommendation_id,rec.items AS recommended,rec.try_new " +
      "FROM desk_makings m JOIN desk_records r ON r.team_id=m.team_id AND r.id=m.id " +
      "LEFT JOIN LATERAL (SELECT id,items,try_new FROM desk_recommendations d WHERE d.team_id=m.team_id " +
      "AND d.artifact_id=m.id ORDER BY d.created_at DESC,d.id DESC LIMIT 1) rec ON true " +
      "WHERE m.team_id=$1 AND m.author_id=$2 AND m.stage<>'done' ORDER BY m.updated_at DESC,m.id DESC",
      [actor.teamId, actor.id]
    )
    return { items:rows.map(row=>({
      id:row.id,title:row.title,format:row.data.making.format,entry:row.entry,stage:row.stage,
      progress:progressOf(row.stage),draftId:row.draft_id,updatedAt:row.updated_at,
      ...(row.recommendation_id && {recommendation:{id:row.recommendation_id,items:row.recommended,tryNew:row.try_new}})
    })) }
  }))
}
