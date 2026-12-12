import { publicRecommendationCandidates } from './visibility.ts'
import { makingFormats } from '../src/making-formats.js'
import { productFormats } from '../src/capability-rules.js'
import { failure } from './auth.ts'
import { ownReadyFiles } from './files.ts'
import { find, insert, recordMaterialUses, transaction } from './core.ts'
import { checkMakingVersion, makingIdea, makingNeed, ownMaking, requiredText, selectedMaterialVersions, taskFiles, viewMaking } from './making-flow.ts'
import { insertMakingDraft } from './making-generation.ts'
import { prunePlanFiles } from './making-plan-shape.ts'

const prefix = '/v1/teams/:teamId/makings'
const fileId = (file: any) => typeof file === 'string' ? file : file?.id


export function registerMakings(app: any, pool: any) {
  app.post(prefix, req => transaction(pool, req, true, async (tx, actor) => {
    if (!req.headers['idempotency-key']) throw failure(422, '缺少本次制作标识')
    const input = req.body || {}
    const title = requiredText(input.title, '成品名称', 1500)
    const brief = requiredText(input.brief, '创作需求', 24000)
    const entry = input.entry ?? 'ai'
    if (!['ai', 'blank'].includes(entry)) throw failure(422, '请选择创作入口')
    if (!Object.hasOwn(makingFormats, input.format)) throw failure(422, '请选择创作类型')
    const picked=await selectedMaterialVersions(tx,actor,input.materials??[],{lockFiles:true})
    const materials=picked.map(({ref})=>ref)
    const files = await taskFiles(tx, actor, input.files)
    const {need,runIds} = await makingNeed(tx,actor,input.need,input.format,entry)
    const idea=await makingIdea(tx,actor,input.idea)
    const artifact = await insert(tx, actor, 'artifact', { title, kind: 'article' }, {
      materials, making: { format: input.format, entry, returned: false },
      ...(idea && {idea,rootIdeaId:idea.rootId})
    }, undefined, false)
    const draft=entry==='blank' && productFormats[input.format].inDesk ? await insertMakingDraft(tx,actor,artifact,input.format,files) : null
    const { rows: [created] } = await tx.query(
      "INSERT INTO desk_makings(team_id,id,author_id,brief,files,requires_template,entry,stage,need,run_ids,draft_id,idea) " +
      "VALUES($1,$2,$3,$4,$5::jsonb,$6,$7,'materials',$8::jsonb,$9::jsonb,$10,$11::jsonb) RETURNING *",
      [actor.teamId, artifact.id, actor.id, brief, JSON.stringify(files), input.requiresTemplate === true, entry,
        JSON.stringify(need),JSON.stringify(runIds),draft?.id??null,JSON.stringify(idea)]
    )
    if (idea) await tx.query(
      "INSERT INTO desk_activity(team_id,metric,source_id,draft_id,owner_id,actor_id,happened_at) " +
      "SELECT team_id,'ideaUses',id,$2,author_id,$3,now() FROM desk_records WHERE team_id=$1 AND id=$4 AND kind='idea' " +
      "ON CONFLICT DO NOTHING",[actor.teamId,artifact.id,actor.id,idea.rootId])
    await recordMaterialUses(tx, actor, artifact.id, materials.map(row => row.id))
    return { artifact, ...viewMaking(created, artifact) }
  }))


  app.patch(prefix + '/:id/files', req => transaction(pool, req, true, async (tx, actor) => {
    const {artifact,making:current}=await ownMaking(tx,actor,req.params.id,true)
    checkMakingVersion(current,req.body?.version)
    if (!['materials','plan','editing'].includes(current.stage) && !(current.stage==='package' && !current.package_received_at))
      throw failure(409,'当前创作阶段无法修改附件')
    const files = req.body.files === undefined ? current.files : await taskFiles(tx, actor, req.body.files)
    const exclude = req.body.exclude
    if (exclude !== undefined && (typeof exclude !== 'string' || !exclude || exclude.length > 200))
      throw failure(422, '要移除的素材附件无效')
    const excluded = [...new Set([...current.excluded_files, ...(exclude ? [exclude] : [])])]
    if (excluded.length > 120) throw failure(422, '排除文件过多，请核对本次选材')
    const removed = new Set([
      ...excluded,
      ...current.files.filter(file => !files.some(next => next.id === file.id)).map(file => file.id)
    ])
    const plan = prunePlanFiles(current.plan,removed)
    const { rows: [state] } = await tx.query(
      "UPDATE desk_makings SET files=$3::jsonb,excluded_files=$4::jsonb,plan=$5::jsonb," +
      "plan_version=plan_version+CASE WHEN plan IS DISTINCT FROM $5::jsonb THEN 1 ELSE 0 END," +
      "plan_confirmed_version=CASE WHEN plan IS DISTINCT FROM $5::jsonb THEN NULL ELSE plan_confirmed_version END," +
      "stage=CASE WHEN plan IS DISTINCT FROM $5::jsonb AND stage='package' THEN 'plan' ELSE stage END," +
      "status=CASE WHEN plan IS DISTINCT FROM $5::jsonb THEN 'review' ELSE status END," +
      "problem='',updated_at=now(),version=version+1 WHERE team_id=$1 AND id=$2 RETURNING *",
      [actor.teamId, artifact.id, JSON.stringify(files), JSON.stringify(excluded), plan ? JSON.stringify(plan) : null]
    )
    return viewMaking(state,artifact)
  }))
  app.get(prefix + '/:id', req => transaction(pool, req, false, async (tx, actor) => {
    const { artifact, making } = await ownMaking(tx, actor, req.params.id)
    const {rows:[recommendation]}=await tx.query("SELECT r.id,r.items,r.candidates,r.try_new AS \"tryNew\", " +
      "(a.status IS DISTINCT FROM 'ok') AS degraded FROM desk_recommendations r LEFT JOIN desk_ai_runs a " +
      "ON a.team_id=r.team_id AND a.id=r.run_id WHERE r.team_id=$1 AND r.artifact_id=$2 " +
      "ORDER BY r.created_at DESC,r.id DESC LIMIT 1",[actor.teamId,artifact.id])
    return {...viewMaking(making,artifact),recommendation:recommendation?{...recommendation,candidates:publicRecommendationCandidates(recommendation.candidates)}:null}
  }))
  app.get(prefix+'/ideas/:id/prefill',req=>transaction(pool,req,false,async(tx,actor)=>{
    const idea=await find(tx,actor,'idea',req.params.id)
    const ids=(idea.data.attachments??[]).map(fileId)
    const {rows}=await tx.query("SELECT id,name,owner_id FROM desk_files WHERE team_id=$1 AND id=ANY($2::text[]) AND state='ready'",
      [actor.teamId,ids])
    const files=await ownReadyFiles(tx,actor,rows.filter(file=>file.owner_id===actor.id).map(file=>file.id))
    return {idea:{id:idea.id,version:idea.version},title:idea.title,brief:idea.body,files,
      readonly:rows.filter(file=>file.owner_id!==actor.id).map(({id,name})=>({id,name}))}
  }))
}
