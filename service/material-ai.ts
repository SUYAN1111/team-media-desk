import { createHash } from 'node:crypto'
import { checkEvidenceRefs, quoteIn } from '../src/ai-tasks/common.js'
import { allowedUsages, productFormats, tiers, usageLabels } from '../src/capability-rules.js'
import { promptVariables } from '../src/file-specs.js'
import { materialCategory, materialFieldsFor, materialLink, materialTemplates, materialValue, validMaterialField,
  withMaterialFields } from '../src/material-library.js'
import { failure } from './auth.ts'
import { checkVersion, find, insert, storedWrite, toRecord, transaction } from './core.ts'
import { canUseFile } from './files.ts'
import { inspectMaterialFiles, materialImages, readSkillAtCommit } from './material-evidence.ts'
import { startOperation } from './operations.ts'
import { isModelFailure, modelTask, personalModel } from './personal-model.ts'
import { readSource } from './source-reader.ts'
import { capabilitySetting } from './team-settings.ts'
import { runTask } from './task-runner.ts'
import { canSeeRestricted } from './visibility.ts'

const root = '/v1/teams/:teamId'
const clip = (value, max) => typeof value === 'string' ? value.slice(0,max) : ''
const object = value => value && typeof value === 'object' && !Array.isArray(value)
const empty = value => value === undefined || value === null || value === '' ||
  (typeof value === 'string' && !value.trim()) || (Array.isArray(value) && !value.length)
const fileId = file => typeof file === 'string' ? file : file?.id
const knownKind = kind => typeof kind === 'string' && Object.hasOwn(materialTemplates, kind)
const kindNames = Object.fromEntries(Object.entries(materialTemplates).map(([kind, { label }]) => [kind, label]))
const kindByName = new Map(Object.entries(kindNames).map(([kind, label]) => [label, kind]))
const cited = (item,evidence) => item.evidence !== undefined &&
  [item.evidence].flat().length > 0 && checkEvidenceRefs(item,evidence)

const pending = value => typeof value === 'string' && /^\s*待补\s*$/.test(value)
const formatNames = Object.fromEntries(Object.entries(productFormats).map(([key, { label }]) => [key, label]))
const formatByName = new Map(Object.entries(productFormats).map(([key, { label }]) => [label, key]))
const usageByName = new Map(Object.entries(usageLabels).map(([key, label]) => [label, key]))
const optionCode = (options, value) =>
  typeof value === 'string' ? Object.keys(options).find(key => options[key] === value.trim()) ?? value.trim() : value

/**
 * Keeps the fields a model filled with cited, well-formed values and drops the rest one by one. Every field here is
 * model-written, so the `status` the model attaches is not trusted; 「待补」 means not filled. Option, format and
 * usage names written in Chinese are mapped to their codes; list entries outside the allowed values are dropped.
 * The SKILL.md body is never taken from the model: the caller copies the fetched file itself.
 */
export function validateCardFields(kind, fields, { evidence, literalEvidence, sceneTags, files }) {
  const definitions = materialFieldsFor(kind)
  const allowed = { formats:Object.keys(productFormats), scenes:sceneTags.scenes, channels:sceneTags.channels }
  const valid = {}
  for (const [key, item] of Object.entries(fields)) {
    if (!Object.hasOwn(definitions,key) || definitions[key].generated || key === 'fields.callable' ||
        key === 'fields.skillBody' || !object(item) || !cited(item,evidence) || empty(item.value) || pending(item.value)) continue
    const definition = definitions[key]
    let { value } = item
    if (definition.type === 'list') {
      const entries = (Array.isArray(value) ? value : typeof value === 'string' ? value.split(/[、，,\n]/) : [])
        .map(entry => typeof entry === 'string' ? entry.trim() : '')
        .map(entry => key === 'formats' ? formatByName.get(entry) ?? entry : entry)
        .filter(entry => entry && entry.length <= 80 && !pending(entry) && (!allowed[key] || allowed[key].includes(entry)))
      if (entries.length) valid[key] = [...new Set(entries)].slice(0,20)
      continue
    }
    if (definition.options) value = optionCode(definition.options, value)
    if (key === 'defaultUsage' && typeof value === 'string') value = usageByName.get(value.trim()) ?? value.trim()
    if (!validMaterialField(value,definition)) continue
    if (definition.quoted && !literalEvidence.some(source => quoteIn(source.text,value))) continue
    if ((key === 'materialUrl' || key === 'source.url') && !materialLink(value)) continue
    if (key === 'defaultUsage' && !allowedUsages(kind,files).includes(value)) continue
    valid[key] = value
  }
  return valid
}

const evidenceRow = (id, label, text, source) => ({ id, label, text, source })
const cardDefinitions = Object.fromEntries(Object.keys(materialTemplates).map(kind => [kind, materialFieldsFor(kind)]))
const usageOptions = files => Object.fromEntries(Object.keys(materialTemplates).map(kind => [kind,allowedUsages(kind,files)]))

async function ideaInputs(tx, actor, id, request) {
  const current = await find(tx, actor, 'idea', id)
  const version = request?.version
  if (!Number.isSafeInteger(version) || version < 1) throw failure(422,'来源灵感版本无效')
  const {rows:[saved]} = await tx.query('SELECT snapshot FROM desk_versions WHERE team_id=$1 AND id=$2 AND version=$3',
    [actor.teamId,id,version])
  const idea = saved?.snapshot
  if (!idea) throw failure(404,'来源灵感版本不可用')
  const ids = request?.imageIds ?? []
  if (!Array.isArray(ids) || ids.length > 4 || ids.some(id => typeof id !== 'string'))
    throw failure(422,'一次最多选择四张分析图片')
  const available = new Set((idea.data?.attachments ?? []).map(fileId))
  const selected = [...new Set(ids)]
  for (const id of selected)
    if (!available.has(id) || !await canUseFile(tx,actor.teamId,actor.id,id)) throw failure(403,'所选图片不可用')
  const url = materialLink(idea.data?.source?.url)
  const privateNote = url ? (await tx.query(
    'SELECT body FROM desk_hot_notes WHERE team_id=$1 AND owner_id=$2 AND url_digest=$3',
    [actor.teamId, actor.id, createHash('sha256').update(url).digest('hex')]
  )).rows[0]?.body : ''
  const { rows:notes } = await tx.query(
    "SELECT CASE WHEN author_id=$3 THEN coalesce(nullif(draft,''),body) ELSE body END AS body FROM desk_hot_idea_notes " +
    "WHERE team_id=$1 AND idea_id=$2 AND (author_id=$3 OR visibility='public') ORDER BY created_at,id",
    [actor.teamId,id,actor.id]
  )
  const { rows:analyses } = await tx.query(
    'SELECT result FROM desk_hot_analyses WHERE team_id=$1 AND idea_id=$2 ORDER BY created_at DESC,id LIMIT 3',
    [actor.teamId,id]
  )
  return { currentVersion:current.version, idea, selected, notes:[privateNote,...notes.map(row=>row.body)].filter(Boolean).join('\n\n'),
    analyses:analyses.map(row=>row.result), sceneTags:(await capabilitySetting(tx,actor.teamId,'sceneTags')).value }
}

async function ideaSource(pool, actor, source, read, signal) {
  const repo = clip(source?.repo,220)
  const projectUrl = /^[\w-]+\/[\w.-]+$/.test(repo) ? 'https://github.com/' + repo : ''
  const urls = [...new Set([projectUrl,materialLink(source?.url)].filter(Boolean))]
  for (const url of urls) {
    const page = await read(pool,actor,url,{signal})
    if (page.text && page.readBy) return { url, excerpt:page.text, readBy:page.readBy, readByMemberId:page.readByMemberId, urls }
  }
  return { url:urls[0] ?? '', excerpt:source?.readBy ? clip(source.excerpt,16000) : '',
    readBy:source?.readBy ?? '', readByMemberId:source?.readByMemberId, urls }
}

// Kinds may come back as their Chinese names; a candidate with an unknown kind or no valid evidence is dropped.
function pickedKinds(value, evidence) {
  if (!Array.isArray(value.candidates)) return { ok:false }
  const candidates = []
  for (const item of value.candidates) {
    const kind = object(item) ? kindByName.get(item.kind) ?? item.kind : null
    if (knownKind(kind) && cited(item,evidence))
      candidates.push({ ...item, kind })
  }
  if (value.candidates.length && !candidates.length) return { ok:false }
  return { ok:true, value:candidates.slice(0,6) }
}

// A candidate outside the requested kinds, or one whose every field was dropped, is skipped; the reply fails only when
// nothing usable is left, so the runner retries with the format reminder.
function detailedCandidates(value, kinds, context) {
  if (!Array.isArray(value.candidates)) return { ok:false }
  const available = [...kinds]
  const proposals = []
  for (const candidate of value.candidates) {
    const kind = object(candidate) ? kindByName.get(candidate.kind) ?? candidate.kind : null
    const offset = knownKind(kind) && object(candidate.fields) ? available.indexOf(kind) : -1
    if (offset === -1) continue
    const fields = validateCardFields(kind,candidate.fields,context)
    if (!Object.keys(fields).length) continue
    available.splice(offset,1)
    proposals.push({ kind, fields })
  }
  if (value.candidates.length && !proposals.length) return { ok:false }
  return { ok:true,value:proposals }
}

function noticesForSource(source) {
  return source.readBy ? [] : ['原文未读取，整理仅依据已有内容及可用图片。']
}

async function attachCandidateFacts(tx, actor, input, origin, run) {
  const draft = await insert(tx,actor,'material',input,{
    ...input.data, ideaSource:origin, card:{...input.data.card,state:'draft',aiRunId:run.id}, untested:true
  })
  await tx.query(
    'INSERT INTO desk_candidate_facts(team_id,draft_id,run_id,card_version,idea_id,kind,owner_id) VALUES($1,$2,$3,$4,$5,$6,$7)',
    [actor.teamId,draft.id,run.id,run.cardVersion,origin.id,input.kind,actor.id]
  )
  return { ...draft, state:'draft', flags:[] }
}

export function registerMaterialAi(app, pool, { read = readSource, skill = readSkillAtCommit, inspect = inspectMaterialFiles } = {}) {
  app.post(root + '/ideas/:id/material-suggestions', async (req,reply) => {
    const replay = req.headers['idempotency-key'] && await storedWrite(pool,req)
    if (replay) return reply.code(202).send(replay)
    const actor = req.actor
    const { idea,currentVersion,selected,notes,analyses,sceneTags } = await transaction(pool,req,false,
      (tx,current) => ideaInputs(tx,current,req.params.id,req.body))
    const operation = await startOperation(pool,req,'material-candidates',{kind:'idea',id:idea.id},14,
      async ({signal,operationId,commit}) => {
        const [source,model] = await Promise.all([ideaSource(pool,actor,idea.data?.source,read,signal),personalModel(pool,actor)])
        const visual = await materialImages(pool,actor,selected,model,signal)
        const files = (idea.data?.attachments ?? []).map(file => ({name:file.name,type:file.type})).filter(file=>file.name)
        const pointer = {kind:'idea',id:idea.id,version:idea.version}
        const evidence = [
          evidenceRow('E1','灵感正文',[idea.title,idea.body,idea.data?.summary,idea.data?.source?.url].filter(Boolean).join('\n'),pointer),
          evidenceRow('E2','有权查看的笔记',clip(notes,16000),pointer),
          evidenceRow('E3','已保存的 T1 分析',JSON.stringify(analyses),pointer),
          evidenceRow('E4','原文',[...source.urls,source.excerpt || '原文未读取'].join('\n'),{...pointer,readBy:source.readBy,readByMemberId:source.readByMemberId}),
          evidenceRow('E5','所选图片',visual.names.join('\n'),pointer),
          evidenceRow('E6','附件',JSON.stringify(files),pointer),
          evidenceRow('E7','素材卡字段定义',JSON.stringify(cardDefinitions),{kind:'material-schema'}),
          evidenceRow('E8','场景标签',JSON.stringify(sceneTags),{kind:'team-setting',field:'sceneTags'})
        ]
        const notices = [...noticesForSource(source),...visual.notices]
        const runInput = { evidence, images:visual.images, subject:pointer, signal, operationId }
        const { value:kinds } = await runTask(pool,actor,'T2','kinds',{
          ...runInput, payload:{ kinds:kindNames }, validate:(value,ctx)=>pickedKinds(value,ctx.evidence)
        })
        let skillPage
        if (kinds.some(item=>item.kind==='skill') && source.url) {
          skillPage = await skill(pool,actor,source.url,signal)
          notices.push(...skillPage.notices)
          if (skillPage.body) evidence[3].text += '\nSKILL.md：\n' + skillPage.body
        }
        const literalEvidence = evidence.filter(item=>['E1','E2','E4'].includes(item.id))
        const candidates = []
        // One kind per call: with long sources a reasoning model ran past 8000 tokens on two or three full cards. A kind
        // the model cannot fill (invalid twice or timed out) is reported and skipped; the run fails only when none is
        // left. Up to six kinds with one retry each, plus the kinds step, is fourteen attempts.
        let lastFailure
        for (const { kind } of kinds) {
          try {
            const { value,run } = await runTask(pool,actor,'T2','fields',{
              ...runInput, payload:{kinds:[kind],allowedUsages:usageOptions([]),formats:formatNames},
              validate:(raw,ctx)=>detailedCandidates(raw,[kind],{...ctx,literalEvidence,sceneTags,files:[]})
            })
            for (const candidate of value) {
              if (candidate.kind === 'skill' && skillPage?.body) candidate.fields['fields.skillBody'] = skillPage.body
              candidates.push({...candidate,run})
            }
          } catch (error) {
            if (!isModelFailure(error) || !['MODEL_INVALID_RESULT','MODEL_TIMEOUT'].includes(error.code)) throw error
            lastFailure = error
            notices.push('「' + kindNames[kind] + '」没有整理出来，可以稍后重试或手工填写。')
          }
        }
        if (lastFailure && !candidates.length) throw lastFailure
        if (!candidates.length) notices.push('可以从当前灵感手工填写素材卡。')
        const result = { notices, readBy:source.readBy, checkedUrl:source.readBy ? source.url : '',
          evidence:evidence.slice(0,6).filter(item=>item.text.trim()).map(item=>item.label) }
        commit(async (tx,current) => {
          const latest = await find(tx,current,'idea',idea.id)
          const { rows:[locked] } = await tx.query(
            'SELECT version,archived_at FROM desk_records WHERE team_id=$1 AND id=$2 FOR SHARE',
            [current.teamId,latest.id])
          if (!locked || locked.version !== currentVersion || locked.archived_at) throw failure(409,'灵感已有修改')
          const origin = {id:idea.id,version:idea.version,authorId:idea.authorId}
          const drafts = []
          for (const candidate of candidates) {
            const {fields,kind,run} = candidate
            const input = withMaterialFields({kind,title:idea.title,data:{}},fields)
            input.data.card.pending = Object.keys(fields)
            if (fields['fields.skillBody'] && skillPage?.source) input.data.card.fields.skillSource=skillPage.source
            drafts.push(await attachCandidateFacts(tx,current,input,origin,run))
          }
          return {...result,drafts}
        })
        return null
      },tiers.large)
    return reply.code(202).send(operation)
  })

  app.post(root + '/materials/:id/assist', async (req,reply) => {
    const replay = req.headers['idempotency-key'] && await storedWrite(pool,req)
    if (replay) return reply.code(202).send(replay)
    const actor = req.actor
    const {item,sceneTags} = await transaction(pool,req,false,async (tx,current) => {
      const row = await find(tx,current,'material',req.params.id)
      if (row.author_id !== current.id) throw failure(403,'只有作者可以辅助填写')
      checkVersion(req.body?.version,row)
      return {item:toRecord(row),sceneTags:(await capabilitySetting(tx,current.teamId,'sceneTags')).value}
    })
    const kind = materialCategory(item.kind), field = req.body?.field
    const definitions = materialFieldsFor(kind)
    if (field !== undefined && (typeof field !== 'string' || !Object.hasOwn(definitions,field) ||
        definitions[field].generated || field === 'fields.callable')) throw failure(422,'这个格子由成员填写或程序读取')
    const operation = await startOperation(pool,req,'material-assist',{kind:'material',id:item.id},2,
      async ({signal,operationId,commit}) => {
        const url = materialLink(item.data.materialUrl)
        const attachments = item.data.attachments ?? []
        const [page,skillPage,files,model] = await Promise.all([
          url ? read(pool,actor,url,{signal}) : null,
          kind==='skill' ? skill(pool,actor,url,signal) : null,
          inspect(pool,actor,attachments,signal),
          personalModel(pool,actor)
        ])
        const visual = await materialImages(pool,actor,attachments.filter(file=>file.type?.startsWith('image/')).slice(0,4).map(fileId),model,signal)
        const pointer = {kind:'material',id:item.id,version:item.version}
        const existing = Object.fromEntries(Object.keys(definitions).map(key=>[key,materialValue(item,key)]).filter(([,value])=>!empty(value)))
        const evidence = [
          evidenceRow('E1','已填写的内容',JSON.stringify(existing),pointer),
          evidenceRow('E2','上传文件的可读取内容',JSON.stringify(files.map(file=>({...file,text:clip(file.text,12000)}))),pointer),
          evidenceRow('E3','链接页面',[url,page?.text || (url?'原文未读取':'')].filter(Boolean).join('\n'),{...pointer,readBy:page?.readBy ?? '',readByMemberId:page?.readByMemberId}),
          evidenceRow('E4','SKILL.md',skillPage?.body ?? '',pointer),
          evidenceRow('E5','素材卡字段',JSON.stringify(definitions),{kind:'material-schema'}),
          evidenceRow('E6','团队场景标签',JSON.stringify(sceneTags),{kind:'team-setting',field:'sceneTags'})
        ]
        const literalEvidence = evidence.filter(item=>['E1','E2','E3','E4'].includes(item.id))
        const {value} = await runTask(pool,actor,'T2b','main',{
          evidence,images:visual.images,subject:pointer,signal,operationId,
          payload:{kind,field,allowedUsages:allowedUsages(kind,attachments),formats:formatNames,
            variables:kind==='prompt'?promptVariables(item.body):[]},
          validate(raw,ctx) {
            if (!object(raw.fields)) return {ok:false}
            const kept = validateCardFields(kind,raw.fields,{...ctx,literalEvidence,sceneTags,files:attachments})
            // Filled values that were all dropped mean the format was missed; a reply of only 「待补」 is a real "nothing found".
            const filled = Object.values(raw.fields).some(item => object(item) && !empty(item.value) && !pending(item.value))
            return {ok:Boolean(Object.keys(kept).length) || !filled, value:kept}
          }
        })
        const fields = Object.fromEntries(Object.entries(value).filter(([key])=>(field===undefined || key===field) && empty(materialValue(item,key))))
        if ((!field || field==='fields.skillBody') && skillPage?.body && empty(materialValue(item,'fields.skillBody')))
          fields['fields.skillBody'] = skillPage.body
        const program = {
          ...(kind==='file' && files.length && { specs:files.map(({id,name,specs})=>({id,name,...specs})) }),
          ...(fields['fields.skillBody'] && skillPage?.source && {skillSource:skillPage.source})
        }
        const notices = [...(url ? noticesForSource(page) : []),...visual.notices,...(skillPage?.notices ?? [])]
        commit(async (tx,current) => {
          const latest = await find(tx,current,'material',item.id,{lock:true})
          checkVersion(item.version,latest)
          return { fields,notices,readBy:page?.readBy ?? '',fileSpecs:files.map(({id,name,specs})=>({id,name,...specs})),
            assistId:operationId,version:item.version,program }
        })
        return null
      },tiers.medium)
    return reply.code(202).send(operation)
  })

  app.post(root + '/materials/:id/organize-feedback', async req => {
    const { material, feedback } = await transaction(pool,req,false,async (tx,actor) => {
      const material = await find(tx,actor,'material',req.params.id)
      if (material.author_id !== actor.id || material.data.preset) throw failure(403,'只有作者可以整理素材说明')
      checkVersion(req.body?.version,material)
      const ids = req.body?.feedbackIds
      if (!Array.isArray(ids) || !ids.length || ids.length > 30 || ids.some(id=>typeof id!=='string'))
        throw failure(422,'请选择要整理的心得，最多三十条')
      const {rows} = await tx.query(
        'SELECT author_id AS "authorId",body,version,restricted FROM desk_material_feedback ' +
        'WHERE team_id=$1 AND material_id=$2 AND id=ANY($3::text[]) ORDER BY created_at,id',[actor.teamId,material.id,ids])
      const visible = rows.filter(note=>canSeeRestricted(actor,{...note,teamId:actor.teamId,targetAuthorIds:[material.author_id]}))
      if (visible.length !== new Set(ids).size) throw failure(404,'部分心得已不可用')
      return {material,feedback:visible}
    })
    const source = {kind:'material',id:material.id,version:material.version}
    const {value} = await runTask(pool,req.actor,'T2b-feedback','main',{
      evidence:[
        evidenceRow('E1','素材',[material.title,material.body,material.data.trial].filter(Boolean).join('\n'),source),
        evidenceRow('E2','有权查看的心得',JSON.stringify(feedback),source)
      ], subject:source, signal:modelTask.getStore()?.signal ?? AbortSignal.timeout(120000),
      validate(raw) {
        const trial = clip(raw.trial,6000)
        return { ok:Boolean(trial.trim()), value:{trial} }
      }
    })
    return value
  })
}
