import { Readable } from 'node:stream'
import { failure } from './auth.ts'
import { draftData, insert } from './core.ts'
import { discardStagedFile, saveFile } from './files.ts'
import { checkMakingVersion, confirmedPlan, ownMaking, transition, viewMaking } from './making-flow.ts'
import { planContext, selectedInputs } from './making-plan.ts'
import { modelFailureMessage } from './personal-model.ts'
import { runImage, runTask } from './task-runner.ts'

export async function insertMakingDraft(tx,actor,artifact,format,files=[]) {
  const {rows:[prefs]}=await tx.query('SELECT data FROM desk_preferences WHERE team_id=$1 AND user_id=$2',[actor.teamId,actor.id])
  const style=prefs?.data?.styleId ? await draftData(tx,actor,{styleId:prefs.data.styleId}) : {}
  const subtype=prefs?.data?.format==='script'?'script':'article'
  return insert(tx,actor,'draft',{title:artifact.title,kind:subtype},{
    making:{artifactId:artifact.id},format:subtype,productFormat:format,...style,
    materials:artifact.data.materials ?? [], attachments:files
  },undefined,false)
}

export async function queueMakingGeneration(tx,actor,id,body,queue,draftVersion?) {
  const {artifact,making,format}=await ownMaking(tx,actor,id,true)
  if (making.entry==='blank') throw failure(409,'空白开始不调用 AI')
  if (draftVersion===undefined) checkMakingVersion(making,body?.version)
  if (body?.allowImage!==undefined && typeof body.allowImage!=='boolean') throw failure(422,'请选择是否生成配图')
  const next=transition(making,'generate',{format})
  const selected=await selectedInputs(tx,actor,artifact,making)
  const draft=making.draft_id ? (await tx.query(
    "SELECT * FROM desk_records WHERE team_id=$1 AND id=$2 AND author_id=$3 AND kind='draft' FOR UPDATE",
    [actor.teamId,making.draft_id,actor.id])).rows[0]
    : await insertMakingDraft(tx,actor,artifact,format,selected.files.filter(file=>file.roles.includes('任务附件')))
  if (!draft || (draftVersion!==undefined && draft.version!==draftVersion)) throw failure(409,'请刷新稿件版本')
  const job=await queue(tx,actor,draft,'generate',{card:'T5',makingId:id,planVersion:making.plan_version,
    withImages:format==='post' && body?.allowImage===true})
  const {rows:[saved]}=await tx.query(
    "UPDATE desk_makings SET draft_id=$3,stage=$4,problem='',version=version+1,updated_at=now() " +
    "WHERE team_id=$1 AND id=$2 RETURNING *",[actor.teamId,id,draft.id,next.stage])
  return {...job,making:viewMaking(saved,artifact)}
}

export async function readGenerationMaking(db,actor,job,lock=false) {
  const record=await ownMaking(db,actor,job.options.makingId,lock)
  const {making}=record
  if (making.entry==='blank') throw failure(409,'空白开始不调用 AI')
  if (making.draft_id!==job.record_id || !confirmedPlan(making) || making.plan_version!==job.options.planVersion ||
      making.stage!==(job.kind==='redraw'?'editing':'generating'))
    throw failure(409,'制作方案已变化，请重新读取')
  return record
}

export async function writeGenerationStage(tx,actor,job,event,runIds={},problem='') {
  if (job.options?.card!=='T5' || job.kind==='redraw') return
  const record=await ownMaking(tx,actor,job.options.makingId,true)
  const {making,format}=record
  if (making.stage!=='generating' || making.draft_id!==job.record_id || making.plan_version!==job.options.planVersion) return
  const next=transition(making,event,{format})
  const ids={...making.run_ids}
  for (const [card,entries] of Object.entries(runIds)) ids[card]=[...(ids[card]??[]),...entries]
  await tx.query("UPDATE desk_makings SET stage=$3,link_prompt=$4,run_ids=$5::jsonb,problem=$6,version=version+1,"+
    "updated_at=now() WHERE team_id=$1 AND id=$2",[actor.teamId,making.id,next.stage,next.link_prompt??making.link_prompt,
    JSON.stringify(ids),problem])
}

export async function produceMaking(pool,actor,job,row,signal,progress,model,staged) {
  const {artifact,making,format}=await readGenerationMaking(pool,actor,job)
  const selected=await selectedInputs(pool,actor,artifact,making)
  const {plan}=making, {t5,t6}=plan
  const runIds={}
  let body=row.body, title=row.title
  const redraw=job.kind==='redraw'
  const notice=format==='post' && (!job.options.withImages || !model.capabilities.image) ? '开启生图后可直接出图' : ''
  const assets=redraw ? structuredClone(row.data.production.assets) : (t6?.images??[]).map((image,index)=>{
    const original=image.references.find(ref=>ref.role==='required-image')
    const file=original && selected.files.find(entry=>entry.id===original.fileId)
    return {target:'image:'+index,prompt:image.prompt,overlayText:image.overlayText,anchor:t5.images?.[index]?.anchor,
      caption:t5.images?.[index]?.caption,size:image.size,...(file && {file}),
      status:file?'original':job.options.withImages?'needs_provider':'planned'}
  })
  if (!redraw) {
    await progress('正在生成正文')
    const input=await planContext(pool,actor,making,artifact,selected,signal)
    const result=await runTask(pool,actor,'T5','body',{evidence:input.evidence,subject:input.subject,signal,
      payload:{format,plan:t5,outline:t5.outline,length:t5.length},
      validate:value=>({ok:typeof value.text==='string' && value.text.trim().length>0 && value.text.length<=60000 &&
        !/\[E\d+\]/u.test(value.text) && Object.keys(value).length===1,value})})
    body=result.value.text
    if (body.length>60000) throw failure(422,'生成的正文超过 60000 字，请减少目标字数')
    title=t5.title
    runIds.T5=result.run.parts??[result.run.id]
  }
  if ((redraw || job.options.withImages) && model.capabilities.image) {
    for (const asset of assets.filter(asset=>asset.status!=='original' && (!redraw || asset.target===job.options.target))) {
      await progress('正在生成配图')
      let file
      try {
        const result=await runImage(pool,actor,{prompt:asset.prompt,subject:{kind:'making',id:making.id},signal,
          save:async image=>{
            file=await saveFile(pool,actor.teamId,actor.id,asset.target.replace(':','-')+image.ext,Readable.from([image.buffer]))
            staged.push(file.id)
            return file.id
          }})
        ;(runIds.T6??=[]).push(result.run.id)
        asset.file=file
        asset.status='ready'
        delete asset.error
      } catch (error) {
        if (file) {
          await discardStagedFile(pool,actor.teamId,file.id)
          staged.splice(staged.indexOf(file.id),1)
        }
        if (signal.aborted || error.offline || ['MODEL_OFFLINE','MODEL_CANCELLED'].includes(error.code) || error.statusCode===409)
          throw error
        asset.error=modelFailureMessage(error)||'图片生成或保存失败，请重试'
        asset.status='failed'
      }
    }
  }
  const oldImages=new Set((row.data.production?.assets??[]).filter(asset=>asset.status!=='original').map(asset=>asset.file?.id))
  const attachments=[
    ...(row.data.attachments??[]).filter(file=>!oldImages.has(typeof file==='string'?file:file.id)),
    ...selected.files.filter(file=>file.roles.includes('required-image') || file.roles.includes('attachment')),
    ...assets.flatMap(asset=>asset.file?[asset.file]:[])
  ]
  const unique=new Map(attachments.map(file=>[typeof file==='string'?file:file.id,file]))
  return {title,body,runIds,data:{...row.data,attachments:[...unique.values()],
    production:{jobId:job.id,aiArticle:redraw?row.data.production.aiArticle:body,
      plan:{coverText:t5.coverText},assets,notice,generatedAt:new Date().toISOString()}}}
}
