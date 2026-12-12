import { randomUUID } from 'node:crypto'
import { materialUrl } from '../src/material-library.js'
import { failure } from './auth.ts'
import { canUseFile, ownReadyFiles } from './files.ts'
import { find, insert, transaction, writeCoreVersion } from './core.ts'
import { checkMakingVersion, ownMaking, transition, viewMaking } from './making-flow.ts'
import { selectedInputs } from './making-plan.ts'
import { bindPostsAtReturn, writeLegacyPublishedLink } from './posts.ts'
import { canSeeRestricted } from './visibility.ts'

const root = '/v1/teams/:teamId'
const text = (value: unknown, limit: number) => {
  if (typeof value !== 'string' || value.length > limit) throw failure(422, '文本字段格式或长度无效')
  return value
}
function link(value: unknown) {
  const raw = text(value, 4096)
  if (!raw.trim()) return ''
  const url = materialUrl(raw)
  if (!url) throw failure(422, '请输入有效的 http 或 https 网址')
  return url
}
function checkVersion(value: unknown, row: any) {
  if (!Number.isSafeInteger(value) || value !== row.version) throw failure(409, '成品已更新，请重新打开')
}
function checkedFileIds(ids: unknown): string[] {
  if (!Array.isArray(ids) || ids.length > 24 || ids.some(id => typeof id !== 'string' || !id))
    throw failure(422, '附件编号无效')
  return [...new Set(ids)]
}
async function updateArtifact(tx: any, actor: any, row: any, data: any, title = row.title, body = row.body) {
  const { rows: [saved] } = await tx.query(
    'UPDATE desk_records SET title=$3,body=$4,data=$5::jsonb,version=version+1,modified_at=now(),subtype=desk_artifact_kind(team_id,$5::jsonb) WHERE team_id=$1 AND id=$2 RETURNING *',
    [actor.teamId, row.id, title, body, JSON.stringify(data)]
  )
  if (row.data.making && !row.data.making.returned && data.making?.returned) {
    await bindPostsAtReturn(tx,actor.teamId,row.id,saved.version)
    await tx.query(
      "INSERT INTO desk_activity(team_id,metric,source_id,owner_id,actor_id,origin,happened_at) VALUES($1,'artifacts',$2,$3,$3,'making',now()) ON CONFLICT DO NOTHING",
      [actor.teamId, row.id, actor.id]
    )
  }
  return writeCoreVersion(tx, saved)
}

async function finishMaking(tx,actor,making,format) {
  const next=transition(making,'returned',{format})
  await tx.query("UPDATE desk_makings SET stage=$3,version=version+1,updated_at=now() WHERE team_id=$1 AND id=$2",
    [actor.teamId,making.id,next.stage])
}

async function finalize(tx,actor,id,input) {
  const {artifact,making,format}=await ownMaking(tx,actor,id,true)
  checkMakingVersion(making,input?.version)
  if (making.stage!=='editing' || !making.draft_id) throw failure(409,'请先在编辑器完成文稿')
  const draft=await find(tx,actor,'draft',making.draft_id,{lock:true})
  checkVersion(input?.draftVersion,draft)
  if (draft.data.making?.artifactId!==artifact.id) throw failure(409,'内部草稿与制作记录不一致')
  const attachments=[...(draft.data.attachments??[])]
  if (making.entry==='blank') {
    const selected=await selectedInputs(tx,actor,artifact,making)
    const present=new Set(attachments.map(file=>typeof file==='string'?file:file.id))
    attachments.push(...selected.files.filter(file=>!present.has(file.id) &&
      (file.roles.includes('required-image') || file.roles.includes('attachment'))))
  }
  for (const id of [...new Set(attachments.map(file=>typeof file==='string'?file:file.id))].sort())
    if (!await canUseFile(tx,actor.teamId,actor.id,id,{lock:true}))
      throw failure(403,'附件不可用')
  await finishMaking(tx,actor,making,format)
  const placement=(making.plan?.t5?.images??[]).map(image=>image.anchor+' · '+image.caption).join('\n')
  const {styleId,styleVersion,styleSnapshot}=draft.data
  return updateArtifact(tx,actor,artifact,{...artifact.data,attachments,
    ...(styleId && {styleId,styleVersion,styleSnapshot}),
    draft:{id:draft.id,version:draft.version,authorId:actor.id},
    making:{...artifact.data.making,returned:true},handoff:{...artifact.data.handoff,...(placement && {placement})}},draft.title,draft.body)
}

export function registerArtifactDelivery(app: any, pool: any) {
  app.post(root + '/artifacts/external', req => transaction(pool, req, true, async (tx, actor) => {
    const title = text(req.body?.title, 1500).trim(), body = text(req.body?.body ?? '', 60000)
    if (!title) throw failure(422, '请填写作品名称')
    const workUrl = link(req.body?.workUrl ?? '')
    const attachments = await ownReadyFiles(tx, actor, checkedFileIds(req.body?.files ?? []))
    if (!workUrl && !attachments.length && !body.trim()) throw failure(422, '请提供作品正文、文件或在线地址')
    const hasVideo = attachments.some(file => file.type?.startsWith('video/'))
    const hasImage = attachments.some(file => file.type?.startsWith('image/'))
    return insert(tx, actor, 'artifact', { title, body, kind: hasVideo ? (hasImage ? 'mixed' : 'video') : 'article' },
      { attachments, handoff: { workUrl, external: true } }, undefined, false)
  }))

  app.patch(root + '/artifacts/:id/handoff', req => transaction(pool, req, true, async (tx, actor) => {
    const row = await find(tx, actor, 'artifact', req.params.id, { lock: true })
    checkVersion(req.body?.version, row)
    const input = req.body
    const data = { ...row.data, handoff: { ...row.data.handoff } }
    if (input.workUrl !== undefined) data.handoff.workUrl = link(input.workUrl)
    const attachmentIds=input.files===undefined?[]:checkedFileIds(input.files)
    const packageIds=input.packageId?checkedFileIds([input.packageId]):[]
    const savedFiles=await ownReadyFiles(tx,actor,[...attachmentIds,...packageIds])
    const byId=new Map(savedFiles.map(file=>[file.id,file]))
    if (input.files !== undefined) data.attachments=attachmentIds.map(id=>byId.get(id))
    if (input.packageId !== undefined) {
      const file=byId.get(packageIds[0])
      if (file && !file.name.toLowerCase().endsWith('.zip')) throw failure(422, '制作包须上传 ZIP 文件')
      data.handoff.package = file || null
    }
    const title = input.title === undefined ? row.title : text(input.title, 1500).trim()
    const body = input.body === undefined ? row.body : text(input.body, 60000)
    if (!title) throw failure(422, '请填写作品名称')
    const returned=data.making && !data.making.returned && ((input.files !== undefined && data.attachments.length) ||
        (input.workUrl !== undefined && data.handoff.workUrl))
    if (data.making && !data.making.entry) throw failure(409,'旧制作不再支持修改')
    if (returned) {
      const {making,format}=await ownMaking(tx,actor,row.id,true)
      if (making.stage!=='package' || !making.package_received_at) throw failure(409,'请先领取接管包，再回传成品')
      await finishMaking(tx,actor,making,format)
      data.making={...data.making,returned:true}
    }
    const result=await updateArtifact(tx,actor,row,data,title,body)
    return returned ? {...result,evaluationDue:true} : result
  }))

  app.post(root+'/makings/:id/finalize',req=>transaction(pool,req,true,async(tx,actor)=>({
    artifact:await finalize(tx,actor,req.params.id,req.body),evaluationDue:true
  })))
  app.post(root+'/makings/:id/final-copy',req=>transaction(pool,req,true,(tx,actor)=>
    finalize(tx,actor,req.params.id,req.body)))

  for (const [path,event] of [['prepare-return','prepare-return'],['link-prompt-shown','link-prompt-shown']]) {
    app.post(root+'/makings/:id/'+path,req=>transaction(pool,req,true,async(tx,actor)=>{
      const {artifact,making,format}=await ownMaking(tx,actor,req.params.id,true)
      checkMakingVersion(making,req.body?.version)
      const next=transition(making,event,{format})
      if (!next.link_prompt) return viewMaking(making,artifact)
      const {rows:[saved]}=await tx.query("UPDATE desk_makings SET link_prompt=$3,version=version+1,updated_at=now() " +
        "WHERE team_id=$1 AND id=$2 RETURNING *",[actor.teamId,making.id,next.link_prompt])
      return viewMaking(saved,artifact)
    }))
  }

  app.get(root + '/artifacts/:id/comments', req => transaction(pool, req, false, async (tx, actor) => {
    const row = await find(tx, actor, 'artifact', req.params.id)
    const { rows } = await tx.query(
      'SELECT id,version,author_id AS "authorId",body,restricted,created_at AS "createdAt" FROM desk_artifact_comments WHERE team_id=$1 AND artifact_id=$2 ORDER BY created_at,id',
      [actor.teamId, row.id]
    )
    return {items:rows.filter(comment=>canSeeRestricted(actor,{...comment,teamId:actor.teamId,targetAuthorIds:[row.author_id]}))}
  }))
  app.post(root + '/artifacts/:id/comments', req => transaction(pool, req, true, async (tx, actor) => {
    const row = await find(tx, actor, 'artifact', req.params.id)
    const body = text(req.body?.body, 6000)
    if (!body.trim()) throw failure(422, '请填写评论')
    if (req.body.restricted!==undefined && typeof req.body.restricted!=='boolean') throw failure(422,'评论可见范围无效')
    const { rows: [comment] } = await tx.query(
      'INSERT INTO desk_artifact_comments(team_id,artifact_id,id,version,author_id,body,restricted) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id,version,body,restricted,author_id AS "authorId"',
      [actor.teamId, row.id, randomUUID(), row.version, actor.id, body,req.body.restricted===true]
    )
    return comment
  }))

  app.put(root + '/artifacts/:id/published-links', req => transaction(pool, req, true, async (tx, actor) => {
    const row = await find(tx, actor, 'artifact', req.params.id, { lock: true })
    checkVersion(req.body?.version, row)
    const publishedLinks=await writeLegacyPublishedLink(tx,actor,row,req.body)
    const saved=await updateArtifact(tx,actor,row,row.data)
    return {...saved,data:{...saved.data,handoff:{...saved.data.handoff,publishedLinks}}}
  }))
}
