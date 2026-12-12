import { ArtifactDelivery } from './teamArtifactDelivery.jsx'
import { ArtifactLikes } from './teamEvaluation.jsx'
import { HotIdeaNotes } from './teamHotIdeaNotes.jsx'
import { SourcePreview } from './teamSource.jsx'
import { DraftMaterials } from './teamDraftMaterials.jsx'
import { IdeaLineage } from './teamIdeas.jsx'
import { StyleCardDetails } from './teamPublishedStyle.jsx'
import { legacyFileKinds, materialCategories, materialCategory, materialTemplates, materialUrl, withMaterialFields } from '../src/material-library.js'
import { IdeaMaterials, MaterialFeedback, MaterialLinks } from './teamMaterialLibrary.jsx'
import { MaterialCard, MaterialConfirmation, MaterialDuplicate, MaterialFlags, changeMaterialField,
  confirmMaterialField, materialIssue, useMaterialAssist, useMaterialPublish, useMaterialSave, useMaterialSettings } from './teamMaterialCard.jsx'
import { tr } from './teamLocale.js'
import { lang, plural, t } from './i18n.js'
import React from 'react'
import {
  enc,
  host,
  request,
  safeUrl,
  tagsFrom,
  uploadFile,
  useOperation,
  useResource,
  write
} from './teamApi.js'
import { composeCover, downloadCover } from './cover.js'
import { downloadMakingPackage, MakingLinkPrompt } from './teamMakingActions.jsx'
import { Icon } from './ui.jsx'
import { reducedMotion, SPRING_SOFT, textLength } from './util.js'
import studioCss from './teamEditor.css'
import { PublishAttachment, PublishForm, deliveryStates } from './teamOperations.jsx'

const labels = { ideas: '灵感', materials: '素材', drafts: '工作稿', styles: '风格', artifacts: '成品' }
export const recordKinds = {
  ideas: [
    ['note', '想法'],
    ['web', '参考链接'],
    ['quote', '摘录']
  ],
  materials: materialCategories,
  artifacts: [
    ['article', '图文'],
    ['video', '视频'],
    ['mixed', '图文视频']
  ],
  drafts: [
    ['article', '文章'],
    ['script', '口播']
  ],
  styles: [['style', '自定义风格']]
}
const fileId = (f) => (typeof f === 'string' ? f : f.id)

// 删除、下架、移除和隐藏。素材草稿（从未发布）删除后不能恢复；发布过的素材下架、灵感移除、成品隐藏都可以恢复。
function SetAsideButton({ type, row, me, team, endpoint, op, refresh, close, tell }) {
  const mine = row.authorId === me.id, admin = team?.role === 'admin', away = Boolean(row.archivedAt)
  let action
  if (type === 'materials' && mine && !row.firstPublishedAt && row.data?.card?.state === 'draft')
    action = { label: '删除草稿', path: '/discard', body: {}, done: '已删除草稿', danger: true,
      confirm: '删除这张素材草稿？删除后不能恢复。' }
  else if (type === 'materials' && row.firstPublishedAt && !row.data?.preset && (mine || admin))
    action = away ? { label: '重新上架', path: '/archive', body: { archived: false }, done: '已重新上架' }
      : { label: '下架素材', path: '/archive', body: { archived: true }, done: '已下架',
        confirm: '下架这条素材？素材库、推荐和新作品里将不再出现；用过它的成品不受影响，之后可以在「已下架」里重新上架。' }
  else if (type === 'ideas' && mine)
    action = away ? { label: '恢复灵感', path: '/archive', body: { archived: false }, done: '已恢复灵感' }
      : { label: '移除灵感', path: '/archive', body: { archived: true }, done: '已移除灵感',
        confirm: '移除这条灵感？之后可以在「已移除」里恢复。' }
  else if (type === 'artifacts' && (mine || admin))
    action = away ? { label: '恢复显示', path: '/hide', body: { hidden: false }, done: '成品已恢复显示' }
      : { label: '隐藏成品', path: '/hide', body: { hidden: true }, done: '成品已隐藏',
        confirm: '隐藏这件成品？它只是不在成品库列表中显示，发布记录和统计都保留，之后可以在「已隐藏」里恢复。' }
  if (!action) return null
  return <button type="button" className={'md-btn' + (action.danger ? ' is-danger' : '')} disabled={op.busy}
    onClick={() => {
      if (action.confirm && !window.confirm(tr(action.confirm))) return
      op.run(async () => {
        await write(endpoint + action.path, 'POST', { version: row.version, ...action.body })
        refresh()
        tell(action.done)
        close()
      })
    }}>{tr(action.label)}</button>
}
export function RecordEditor({
  base,
  team,
  people,
  me,
  defaultStyleId,
  defaultFormat,
  localDemo,
  revision,
  refresh,
  target,
  close,
  assistant,
  navigate,
  open,
  tell,
  legacyPublishing = false
}) {
  const { type } = target
  const material = type === 'materials'
  const prefill = material ? target.prefill : undefined
  const [row, setRow] = React.useState(target.row)
  const [title, setTitle] = React.useState(row?.title || prefill?.title || '')
  const [body, setBody] = React.useState(row?.body || prefill?.body || '')
  const [tags, setTags] = React.useState((row?.tags || []).join('，'))
  const initialFormat = row?.data?.format || (row?.kind === 'script' || (!row && defaultFormat === 'script') ? 'script' : 'article')
  const [kind, setKind] = React.useState(row?.kind || prefill?.kind || (type === 'drafts' ? initialFormat : material ? 'prompt' : recordKinds[type][0][0]))
  const [link, setLink] = React.useState(row?.data?.source?.url || '')
  const [summary, setSummary] = React.useState(row?.data?.summary || prefill?.summary || '')
  const [materialLink, setMaterialLink] = React.useState(row?.data?.materialUrl ?? row?.data?.source?.url ?? '')
  const [trial, setTrial] = React.useState(row?.data?.trial || '')
  const [untested, setUntested] = React.useState(row?.data?.untested !== false)
  const [card, setCard] = React.useState(() => ({ source:{origin:'original'}, ...row?.data?.card }))
  const [cardIssue, setCardIssue] = React.useState(null)
  const [duplicate, setDuplicate] = React.useState(null)
  const [assistIds, setAssistIds] = React.useState([])
  const [fileSpecs, setFileSpecs] = React.useState([])
  const [assistNotices, setAssistNotices] = React.useState([])
  const [related, setRelated] = React.useState(row?.data?.relatedMaterials || [])
  const [choosingRelated, chooseRelated] = React.useState(false)
  const [converting, setConverting] = React.useState(target.organize === true)
  const [purpose, setPurpose] = React.useState(row?.data?.plugin?.purpose || '')
  const [useCase, setUseCase] = React.useState(row?.data?.plugin?.useCase || '')
  const [notes, setNotes] = React.useState(row?.data?.outline || '')
  const [files, setFiles] = React.useState(row?.data?.attachments || prefill?.attachments || [])
  const [materialRefs, setRefs] = React.useState(row?.data?.materials || [])
  const [appliedMaterials, setAppliedMaterials] = React.useState(row?.data?.appliedMaterials || [])
  const [style, setStyle] = React.useState(row ? row.data?.styleId || '' : null)
  const [audience, setAudience] = React.useState(row?.data?.audience || '')
  const [angle, setAngle] = React.useState(row?.data?.angle || '')
  const [format, setFormat] = React.useState(initialFormat)
  const [imageCount, setImageCount] = React.useState(row?.data?.imageCount ?? 2),
    [shotCount, setShotCount] = React.useState(row?.data?.shotCount ?? 6)
  const [withImages, draw] = React.useState(!!row?.data?.withImages)
  const [publishing, publish] = React.useState(legacyPublishing && type === 'artifacts' && !!target.publish && !target.snapshot)
  const [submittingGeneration, setSubmittingGeneration] = React.useState(false)
  const [uploadingFile, setUploadingFile] = React.useState('')
  const [job, setJob] = React.useState('')
  const [jobRevision, updateJob] = React.useReducer(n => n + 1, 0)
  const [settledJob, setSettledJob] = React.useState('')
  const [copyKey] = React.useState(() => crypto.randomUUID())
  const [createKey] = React.useState(() => crypto.randomUUID())
  const firstDraftSave = React.useRef(null)
  const archiveAttempt = React.useRef(null)
  const [makingOverride,setMaking] = React.useState(target.making)
  const [returnAfterPrompt,setReturnAfterPrompt] = React.useState(false)
  const finalAttempt = React.useRef(null)
  const input = React.useRef(null)
  const bodyVisited = React.useRef(false)
  const fileInput = React.useRef(null)
  const studio = React.useRef(null)
  const back = React.useRef(null)
  const publication = React.useRef(null)
  const publicationEdited = React.useRef(false)
  const opening = React.useRef(target)
  const values = { title, body, tags, kind, link, summary, materialLink, trial, untested, card, related, purpose, useCase, notes, files, materialRefs, appliedMaterials, style, audience, angle, format, imageCount, shotCount, withImages }
  const savedValues = React.useRef(values)
  const op = useOperation()
  const materialSettings = useMaterialSettings(base, material)
  const materialSave = useMaterialSave(base, acceptMaterial)
  const materialPublish = useMaterialPublish(base, acceptMaterial)
  const materialAssist = useMaterialAssist(base)
  const editable = !target.snapshot && (!row || (row.authorId === me.id && type !== 'artifacts'))
  const canTag = !target.snapshot && row && row.authorId === me.id && type === 'artifacts'
  const makingId=type==='drafts'?row?.data?.making?.artifactId:undefined
  const makingPath=makingId?base+'/makings/'+enc(makingId):''
  const makingResource=useResource(makingPath,revision)
  const fetchedMaking=makingResource.value
  const making=fetchedMaking && (!makingOverride?.version || fetchedMaking.version>makingOverride.version)?fetchedMaking:makingOverride
  const blankMaking=making?.entry==='blank'
  const materials = useResource(type === 'drafts' && (!makingId || blankMaking) ? base + '/materials'+(makingId?'?library=1':'') : '', revision)
  const relatedOptions = useResource(choosingRelated ? base + '/materials?library=1' : '', revision)
  const styles = useResource(type === 'drafts' ? base + '/styles' : '', revision)
  const endpoint = base + '/' + type + (row ? '/' + enc(row.id) : '')
  const savedJob = useResource(row && editable && type === 'drafts' ? endpoint + '/generation' : '', revision)
  const previousJob = savedJob.value
  const relevantJob = previousJob?.result?.version >= row?.version ||
    (previousJob?.recordVersion === row?.version && previousJob?.status !== 'done')
  const activeJob = job || (relevantJob && previousJob?.id)
  const jobState = useResource(activeJob ? base + '/generations/' + enc(activeJob) : '', jobRevision, settledJob === activeJob ? 0 : 2000)
  const latest = useResource(row ? endpoint : '', revision, 20000)
  const enrichPath =
    row &&
    !target.snapshot &&
    row.authorId === me.id &&
    type === 'ideas'
      ? base + '/records/' + enc(row.id) + '/enrichment'
      : ''
  const enrich = useResource(enrichPath, revision, 12000)
  const unavailable = row && [401, 403, 404].includes(latest.status)

  React.useLayoutEffect(() => {
    const el = studio.current
    if (!el) return
    const trigger = opening.current.trigger || document.activeElement
    const rect = trigger?.matches?.('button, a, [tabindex]') && trigger.getBoundingClientRect()
    const origin = opening.current.origin || (rect && { x: rect.x, y: rect.y, w: rect.width, h: rect.height })
    const desk = el.closest('.tm-desk')
    back.current?.focus({ preventScroll: true })
    let animation
    if (!reducedMotion() && el.animate) {
      if (origin?.w > 0 && origin?.h > 0) {
        const bounds = el.getBoundingClientRect()
        const inset = `inset(${origin.y - bounds.top}px ${bounds.right - origin.x - origin.w}px ${bounds.bottom - origin.y - origin.h}px ${origin.x - bounds.left}px round 20px)`
        animation = el.animate([{ clipPath: inset }, { clipPath: 'inset(0 round 0px)' }], SPRING_SOFT)
      } else {
        animation = el.animate([{ opacity: 0, transform: 'translateY(10px)' }, { opacity: 1, transform: 'none' }], { duration: 320, easing: 'ease-out' })
      }
    }
    return () => {
      animation?.cancel()
      if (el.contains(document.activeElement) || document.activeElement === document.body) {
        const destination = trigger?.isConnected && !el.contains(trigger) && trigger !== document.body
          ? trigger : desk?.querySelector('nav [aria-current="page"]')
        destination?.focus({ preventScroll: true })
      }
    }
  }, [])
  React.useEffect(() => {
    if (publishing) publication.current?.querySelector('select')?.focus()
    else publicationEdited.current = false
  }, [publishing])
  React.useEffect(() => {
    if (['done', 'failed', 'cancelled'].includes(jobState.value?.status)) setSettledJob(activeJob)
  }, [activeJob, jobState.value?.status])
  function mayDiscardEdits() {
    const dirty = publicationEdited.current || Object.keys(values).some(key => values[key] !== savedValues.current[key])
    return !dirty || window.confirm(lang() === 'en' ? 'Discard unsaved changes?' : '放弃当前未保存的修改？')
  }
  function resourceData() {
    const data = { attachments: files }
    if (type === 'ideas') Object.assign(data, { summary, outline: notes })
    if (type === 'materials' || type === 'artifacts') data.summary = summary
    if (material) Object.assign(data, { materialUrl: materialLink, trial, untested, relatedMaterials: related })
    if (type === 'materials' && kind === 'plugin') data.plugin = { purpose, useCase }
    if (type === 'drafts')
      Object.assign(data, {
        ...(!makingId && {materials: materialRefs.map(({ id, version, usage }) => ({ id, version, usage })),
          appliedMaterials: appliedMaterials.map(({ id, version, usage }) => ({ id, version, usage }))}),
        ...(style === null ? {} : { styleId: style }),
        format,
        audience,
        angle,
        withImages,
        imageCount,
        shotCount
      })
    return data
  }
  async function save(manual = false, replayKey, flow = making) {
    const data = resourceData()
    const payload = { title, body, kind, tags: tagsFrom(tags), data }
    if (manual && type === 'drafts') payload.manualSave = true
    if (row) payload.version = row.version
    if (makingId && blankMaking && JSON.stringify(materialRefs)!==JSON.stringify(savedValues.current.materialRefs)) {
      const updated=await write(makingPath+'/materials','PUT',{version:flow.version,draftVersion:row.version,
        materials:materialRefs.map(({id,version,usage})=>({id,version,usage}))},crypto.randomUUID())
      payload.version=updated.draftVersion
      setMaking(updated)
      setRow(await request(endpoint))
      savedValues.current={...savedValues.current,materialRefs}
    }
    const newWebIdea = !row && type === 'ideas' && link
    if (newWebIdea) {
      if (!safeUrl(link)) throw Error('请输入有效的公开网址')
      payload.url = link
    }
    let next
    if (row || type !== 'drafts') {
      next = await write(newWebIdea ? endpoint + '/from-web' : endpoint,
        row ? 'PATCH' : 'POST', payload, row ? replayKey : createKey)
    } else {
      // Recover the first write even if the user edited the draft after a lost create response.
      const attempt = firstDraftSave.current ??= { payload, signature: JSON.stringify(payload) }
      try {
        attempt.record ??= await write(endpoint, 'POST', attempt.payload, createKey)
      } catch (error) {
        if (error.status >= 400 && error.status < 500) firstDraftSave.current = null
        throw error
      }
      async function finishPendingEdit() {
        if (!attempt.update) return
        const { payload: edit, signature, key } = attempt.update
        try {
          attempt.record = await write(endpoint + '/' + enc(attempt.record.id), 'PATCH',
            { ...edit, version: attempt.record.version }, key)
        } catch (error) {
          if (error.status >= 400 && error.status < 500) setRow(attempt.record)
          throw error
        }
        attempt.signature = signature
        delete attempt.update
      }
      await finishPendingEdit()
      const signature = JSON.stringify(payload)
      if (attempt.signature !== signature) {
        attempt.update = { payload, signature, key: crypto.randomUUID() }
        await finishPendingEdit()
      }
      next = attempt.record
    }
    savedValues.current = values
    setRow(next)
    refresh()
    return next
  }
  async function makeDraft() {
    if (!mayDiscardEdits()) return
    const prefill=await request(base+'/makings/ideas/'+enc(row.id)+'/prefill')
    open({type:'makings',entry:'ai',prefill})
  }
  async function returnMaking(flow=making) {
    if (!flow?.version) return
    if (flow.linkPrompt==='pending') {
      setReturnAfterPrompt(true)
      return
    }
    if (flow.linkPrompt==='none') {
      const next=await write(makingPath+'/prepare-return','POST',{version:flow.version},crypto.randomUUID())
      setMaking(next)
      if (next.linkPrompt==='pending') {
        setReturnAfterPrompt(true)
        return
      }
      flow=next
    }
    const signature=JSON.stringify([title,body,tags,kind,files,materialRefs])
    if (!finalAttempt.current || finalAttempt.current.signature!==signature)
      finalAttempt.current={signature,key:crypto.randomUUID(),saveKey:crypto.randomUUID()}
    const attempt=finalAttempt.current
    attempt.draft??=await save(false,attempt.saveKey,flow)
    try {
      if (!attempt.payload) {
        const current=await request(makingPath)
        attempt.payload={version:current.version,draftVersion:attempt.draft.version}
      }
      const result=await write(makingPath+'/finalize','POST',attempt.payload,attempt.key)
      refresh()
      open({type:'artifacts',row:result.artifact,evaluationDue:result.evaluationDue})
    } catch (error) {
      if (error.status>=400 && error.status<500) finalAttempt.current=null
      throw error
    }
  }
  async function overlayImage(asset,index) {
    const canvas=await composeCover({src:fileLink(asset.file),text:asset.overlayText.join('\n'),preserveSize:true})
    const blob=await new Promise((resolve,reject)=>canvas.toBlob(value=>value?resolve(value):reject(Error('无法合成图片')),'image/png'))
    const file=await uploadFile(base,new File([blob],'图'+String(index+1).padStart(2,'0')+'-含文字.png',{type:'image/png'}))
    setFiles(previous=>[...previous.filter(item=>fileId(item)!==asset.file.id),file])
  }
  async function exportMaking(imagesOnly=false) {
    if (Object.keys(values).some(key=>values[key]!==savedValues.current[key])) await save()
    await downloadMakingPackage(makingPath+(imagesOnly?'/image-package':'/package?mode=editor'),imagesOnly?'POST':'GET')
  }
  async function copy() {
    const next = await write(endpoint + '/copy', 'POST', {}, copyKey)
    refresh()
    if (type === 'ideas') {
      tell(tr(next.alreadyCollected ? '已在我的灵感，已打开已有副本' : '已加入我的灵感，改写后会展示在总灵感。'))
    } else {
      tell('已收为自己的' + labels[type])
    }
    open({ type, row: next })
  }
  async function archive(openPublishing) {
    const signature = JSON.stringify([title, body, kind, tagsFrom(tags), resourceData()])
    let attempt = archiveAttempt.current
    if (!attempt || attempt.signature !== signature ||
      (row?.version !== attempt.originalVersion && row?.version !== attempt.saved?.version)) {
      attempt = { signature, originalVersion: row?.version, saveKey: crypto.randomUUID(), key: crypto.randomUUID() }
      archiveAttempt.current = attempt
    }
    // Both writes can commit before a lost response. Replay each with its original version.
    if (!attempt.saved) attempt.saved = await save(false, attempt.saveKey)
    const item = await write(
      base + '/drafts/' + enc(attempt.saved.id) + '/archive',
      'POST',
      { version: attempt.saved.version },
      attempt.key
    )
    refresh()
    open({ type: 'artifacts', row: item, publish: openPublishing })
  }
  async function generate() {
    if (body.trim() && !window.confirm(tr('AI 将重写现有正文，继续吗？'))) return
    setSubmittingGeneration(true)
    try {
      const saved = await save()
      const result = await write(base + '/drafts/' + enc(saved.id) + '/generate', 'POST', {
        version: saved.version,
        withImages
      })
      setJob(result.id)
    } finally {
      setSubmittingGeneration(false)
      refresh()
    }
  }
  async function readGeneration() {
    const differentBase = task.recordVersion !== row.version
    if (differentBase) {
      if (!mayDiscardEdits()) return
    } else {
      const changed = title !== savedValues.current.title || body !== savedValues.current.body || files !== savedValues.current.files
      if (changed && !window.confirm(tr('用生成结果替换尚未保存的标题、正文和附件？'))) return
    }
    const updated = await request(endpoint)
    if (updated.version !== task.result?.version) {
      refresh()
      throw Error(tr('工作稿已有较新版本，请读取最新版本。'))
    }
    if (differentBase) {
      close()
      setTimeout(() => open({ type, row: updated }), 0)
      return
    }
    const updatedFiles = updated.data?.attachments || []
    savedValues.current = { ...savedValues.current, title: updated.title, body: updated.body, files: updatedFiles }
    setRow(updated)
    setTitle(updated.title)
    setBody(updated.body)
    setFiles(updatedFiles)
    setJob('')
    refresh()
  }
  function applyMaterials(action, selected) {
    function rememberUsed(items) {
      setAppliedMaterials(previous => {
        const next = [...previous]
        for (const { id, version, title } of items) {
          if (!next.some(ref => ref.id === id && ref.version === version && ref.usage === action))
            next.push({ id, version, usage: action, title })
        }
        return next
      })
    }
    if (action === 'insert') {
      const sources = selected.filter(item => item.body?.trim())
      const text = sources.map(item => item.body).join('\n\n')
      if (!text) throw Error(tr('所选素材没有可以插入的正文。'))
      const field = input.current
      const start = bodyVisited.current ? field.selectionStart : field.value.length
      const end = bodyVisited.current ? field.selectionEnd : field.value.length
      setBody(field.value.slice(0, start) + text + field.value.slice(end))
      rememberUsed(sources)
      requestAnimationFrame(() => {
        if (!field.isConnected) return
        field.focus()
        field.setSelectionRange(start + text.length, start + text.length)
      })
      tell(sources.length < selected.length ? '已插入文字，跳过了没有正文的素材。' : '已插入正文')
      return
    }
    if (action === 'attach') {
      const sources = selected.filter(item => item.data?.attachments?.length)
      if (!sources.length) throw Error(tr('所选素材没有附件。请选带文件的素材，或直接上传文件。'))
      const unique = new Map(files.map(file => [fileId(file), file]))
      const applied = []
      for (const item of sources) {
        const before = unique.size
        for (const file of item.data.attachments) if (!unique.has(fileId(file))) unique.set(fileId(file), file)
        if (unique.size > before) applied.push(item)
      }
      if (applied.length) {
        setFiles([...unique.values()])
        rememberUsed(applied)
      }
      tell(applied.length ? '已加入稿件附件' : '这些文件已在稿件附件中。')
      return
    }
    const updated = new Map(materialRefs.map(ref => [ref.id, ref]))
    for (const item of selected) updated.set(item.id, { id: item.id, version: item.version, usage: action })
    setRefs([...updated.values()])
    if (!title.trim() && !body.trim() && !files.length) setTitle(selected[0].title)
  }
  function discussDraft() {
    const el = input.current
    if (body !== (row.body || '') || title !== (row.title || ''))
      throw Error(tr('请先保存稿件，再到对话中讨论。'))
    const draft = { draftId: row.id, version: row.version }
    if (!el || el.selectionEnd === el.selectionStart) return assistant(draft)
    return assistant({
      ...draft,
      start: el.selectionStart,
      end: el.selectionEnd,
      selectedText: el.value.slice(el.selectionStart, el.selectionEnd)
    })
  }
  const src = row?.data?.source
  const materialType = materialCategory(kind)
  const materialForm = { kind:materialType,title,body,tags:tagsFrom(tags),
    data:{...resourceData(),card} }
  const materialDirty = () => Object.keys(values).some(key=>values[key]!==savedValues.current[key])
  function acceptMaterial(saved) {
    setRow(saved)
    setAssistIds([])
    savedValues.current = values
    refresh()
  }
  function fillMaterial(form) {
    setTitle(form.title)
    setBody(form.body)
    setTags(form.tags.join('，'))
    setMaterialLink(form.data.materialUrl)
    setSummary(form.data.summary)
    setTrial(form.data.trial)
    setUntested(form.data.untested)
    setCard(form.data.card)
  }
  function fieldChange(key, value) {
    if (cardIssue?.field === key) setCardIssue(null)
    if (key==='materialUrl') setDuplicate(null)
    fillMaterial(changeMaterialField(materialForm,key,value))
  }
  function confirmField(key) {
    setCard(confirmMaterialField(materialForm,key).data.card)
    setCardIssue(null)
  }
  function materialError(error) {
    if (error.field) setCardIssue({field:error.field,message:error.message})
    if (error.code==='DUPLICATE_ENTRY') {
      setDuplicate(error.duplicate)
      return
    }
    throw error
  }
  async function saveMaterial() {
    try {
      await materialSave(materialForm,row,assistIds)
      tell('已保存')
      close()
    } catch(error) { materialError(error) }
  }
  async function releaseMaterial(allowDuplicate = false) {
    const issue = materialIssue(materialForm,materialSettings,row)
    setCardIssue(issue)
    if (issue) throw Error(issue.message)
    try {
      const saved = row && !materialDirty() ? row : await materialSave(materialForm,row,assistIds)
      await materialPublish(saved,allowDuplicate)
      tell('已发布')
      close()
    } catch(error) { materialError(error) }
  }
  async function organizeMaterial(field) {
    const form = !row && !materialForm.title.trim() ? {...materialForm,title:files[0]?.name || materialTemplates[materialType].label} : materialForm
    try {
      const saved = row && !materialDirty() ? row : await materialSave(form,row,assistIds)
      const result = await materialAssist.run(saved,field)
      const next = withMaterialFields(form,result.fields)
      next.data.card.pending = [...new Set([...(card.pending ?? []),...Object.keys(result.fields)])]
      fillMaterial(next)
      setAssistIds(ids=>[...(saved===row?ids:[]),result.assistId])
      setFileSpecs(result.fileSpecs)
      setAssistNotices(result.notices)
    } catch(error) { materialError(error) }
  }
  function useRelatedExperience() {
    setKind('experience')
    setRelated([...new Set([...related,duplicate.id])])
    setCard({...card,fields:{},pending:(card.pending ?? []).filter(key=>!key.startsWith('fields.'))})
    setDuplicate(null)
  }
  const origin = row?.data?.origin || row?.data?.idea
  const disabled = op.busy || !editable
  const hasContent = !!(title.trim() || body.trim() || files.length)
  const task = jobState.value || (activeJob && previousJob?.id === activeJob ? previousJob : null)
  const jobStatus = task?.status
  const jobPending = !!activeJob && (!jobStatus || ['queued', 'running'].includes(jobStatus))
  const resultReady = jobStatus === 'done' && task.result?.version > row?.version
  const shownStyle = style ?? (row ? row.data?.styleId || '' : defaultStyleId || '')
  const newer = !target.snapshot && latest.value && row && latest.value.version > row.version
  const fileLink = (f) => base + '/files/' + enc(fileId(f))
  const downloadText = () => {
    const url = URL.createObjectURL(new Blob([body], { type: 'text/markdown;charset=utf-8' }))
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = (title || '工作稿') + '.md'
    anchor.click()
    setTimeout(() => URL.revokeObjectURL(url), 500)
  }
  function studioKey(event) {
    if (event.defaultPrevented || event.target.closest('[role="dialog"]') !== studio.current) return
    if (event.key === 'Escape' && !op.busy && !publishing &&
      !/^(INPUT|TEXTAREA|SELECT)$/.test(event.target.tagName)) {
      event.preventDefault()
      back.current?.click()
    }
    if (event.key !== 'Tab') return
    const controls = [...studio.current.querySelectorAll('button:not(:disabled), a[href], input:not(:disabled), textarea:not(:disabled), select:not(:disabled), summary, [tabindex="0"]')]
      .filter(control => control.tabIndex >= 0 && control.getClientRects().length)
    if (!controls.length) return
    const first = controls[0], last = controls[controls.length - 1]
    if (event.shiftKey ? event.target === first : event.target === last) {
      event.preventDefault()
      const destination = event.shiftKey ? last : first
      destination.focus()
    }
  }
  const heading = row ? tr(labels[type]) : tr('新建') + tr(labels[type])
  const bodyLabel = type === 'ideas' ? '完整原话' : material ?
    ((!row || row.data?.materialTemplate) ? materialTemplates[materialType]?.body : '') || '素材内容与用法' : '正文'
  const kindField = <label>
    {tr('类型')}
    <select aria-label={tr('类型')} disabled={disabled} value={kind} onChange={e => {
      setKind(e.target.value)
      if (material) {
        setCard({...card,fields:{},defaultUsage:'',pending:(card.pending ?? []).filter(key=>key!=='defaultUsage' && !key.startsWith('fields.'))})
        setDuplicate(null)
      }
    }}>
      {!recordKinds[type].some(([id]) => id === kind) && <option value={kind}>
        {material && legacyFileKinds.includes(kind) ? tr('文件素材') : kind}
      </option>}
      {recordKinds[type].filter(([id]) => !material || id !== 'file' || !legacyFileKinds.includes(kind))
        .map(([id, label]) => <option key={id} value={id}>{tr(label)}</option>)}
    </select>
  </label>
  const media = new Map()
  for (const file of [...(row?.data?.production?.assets || []).map(asset => asset.file), ...files]) {
    if (file?.id && file.type?.startsWith('image/')) media.set(file.id, file)
  }
  const words = textLength(body)
  const videoCount = files.filter(file => file?.type?.startsWith('video/')).length
  const artifactSources = type === 'artifacts'
    ? [row?.data?.materials, row?.data?.appliedMaterials].flatMap(refs => Array.isArray(refs) ? refs : [])
    : []
  const attachments = (
    <fieldset hidden={type === 'drafts' && !files.length} className="tm-editor-files">
      <legend>{tr(type === 'drafts' ? '稿件附件' : '附件')}</legend>
      {files.map((f, i) => (
        <div key={fileId(f) + ':' + i} className="tm-attachment">
          {!f.type ? <PublishAttachment file={f} url={fileLink(f)} id={fileId(f)} index={i} /> : f.type.startsWith('image/') ? (
            <img alt={f.name || '素材图片'} src={fileLink(f)} />
          ) : f.type?.startsWith('video/') ? (
            <video controls preload="metadata" src={fileLink(f)} />
          ) : null}
          {f.type && <a target="_blank" rel="noopener noreferrer" href={fileLink(f)}>
            {f.name || fileId(f)}
          </a>}
          {editable && (
            <>
              <button className="md-btn"
                disabled={!i || op.busy}
                onClick={() => {
                  const a = [...files]
                  ;[a[i - 1], a[i]] = [a[i], a[i - 1]]
                  setFiles(a)
                }}
              >
                {tr('上移')}
              </button>
              <button className="md-btn" disabled={op.busy} onClick={() => setFiles(files.filter((_, n) => n !== i))}>
                {tr('移除')}
              </button>
            </>
          )}
        </div>
      ))}
      {editable && (
        <label hidden={type === 'drafts'}>
          {tr('添加文件')}
          <input
            ref={fileInput}
            type="file"
            multiple
            disabled={op.busy}
            onChange={(e) => {
              const batch = Array.from(e.target.files)
              e.target.value = ''
              op.run(async () => {
                try {
                  for (const f of batch) {
                    setUploadingFile(f.name)
                    const ref = await uploadFile(base, f)
                    setFiles((v) => [
                      ...v,
                      { id: ref.id, name: ref.name || f.name, type: ref.type || f.type }
                    ])
                  }
                } finally {
                  setUploadingFile('')
                }
              })
            }}
          />
        </label>
      )}
    </fieldset>
  )
  return (
    <section className="tm-sheet md-studio tm-record-studio" ref={studio} role="dialog" aria-modal="true"
      aria-label={labels[type] + '详情'} onKeyDown={studioKey}>
      <style>{studioCss}</style>
      <header className="tm-record-head">
        {!converting && <button type="button" className="md-icon-btn" aria-label={tr('关闭')} title={tr('关闭')} ref={back}
          disabled={op.busy && !unavailable} onClick={() => { if (unavailable || mayDiscardEdits()) close() }}>
          <Icon name="chevL" size={19} />
        </button>}
        <h2>{heading}</h2>
        {type === 'artifacts' && row && !target.snapshot && <ArtifactLikes base={base} row={row} me={me} revision={revision} />}
      </header>
      {unavailable ? <p className="tm-record-unavailable" role="alert">{latest.error}</p> :
        converting && row ? <IdeaMaterials base={base} idea={row} refresh={refresh} revision={revision} open={open}
          close={() => { setConverting(false); requestAnimationFrame(() => back.current?.focus()) }} /> : <>
      <div className="tm-record-page">
        {op.error && (type !== 'drafts' || !editable) && <p role="alert">{op.error}</p>}
        {newer && (
          <p role="status">
            {tr('已有更新。')}
            <button className="md-btn"
              onClick={() => {
                if (!mayDiscardEdits()) return
                close()
                setTimeout(() => open({ type, row: latest.value }), 0)
              }}
            >
              {tr('读取最新版本')}
            </button>
          </p>
        )}
        <div className="tm-fields tm-record-fields">
          <div className="md-tile md-tile-hero tm-record-hero">
            <div className="md-hero-copy">
              <label className="tm-record-title">
                {tr('标题')}
                <textarea className="md-hero-title" rows={2} value={title} readOnly={disabled} aria-label={tr('标题')}
                  placeholder={tr('未命名')}
                  onChange={(e) => {
                    const value=e.target.value.replace(/[\r\n]+/g, ' ')
                    if (material) fieldChange('title',value)
                    else setTitle(value)
                  }} />
              </label>
              {material && <MaterialConfirmation value={materialForm} field="title" confirm={confirmField} disabled={disabled}/>}
              {(words > 0 || media.size > 0 || videoCount > 0) && (
                <div className="md-hero-stats">
                  {words > 0 && <span className="md-hero-stat"><Icon name="pen" size={14} />{words} {t('字', { s: plural(words, '', 's') })}</span>}
                  {media.size > 0 && <span className="md-hero-stat"><Icon name="image" size={14} />{media.size} {t('张图', { s: plural(media.size, '', 's') })}</span>}
                  {videoCount > 0 && <span className="md-hero-stat"><Icon name="film" size={14} />{videoCount} {tr('视频')}</span>}
                </div>
              )}
            </div>
            {media.size > 0 && <div className="md-collage">
              {[...media.values()].slice(0, 3).map((file, i) => (
                <div key={file.id} className={i === 0 ? 'md-collage-main' : 'md-collage-side is-' + (i - 1)}>
                  <a href={fileLink(file)} target="_blank" rel="noopener noreferrer" className="tm-record-cover">
                    <img src={fileLink(file)} alt={file.name || tr('图片')} />
                  </a>
                </div>
              ))}
            </div>}
          </div>
          <div className="tm-record-paper">
            {makingId && making && <small>来自一键创作 · {making.title}</small>}
            {type === 'drafts' && <DraftMaterials base={base} library={materials} refs={materialRefs}
              making={makingId ? {format:making?.format??row?.data.productFormat} : undefined}
              setRefs={setRefs} disabled={disabled} editable={editable&&(!makingId||blankMaking)} run={op.run} apply={applyMaterials}>
              {editable && <button type="button" className="md-btn" disabled={disabled} onClick={() => fileInput.current?.click()}>
                <Icon name="upload" />{tr('添加图片、视频或文件')}
              </button>}
            </DraftMaterials>}
            {type === 'drafts' && uploadingFile && <small role="status">{tr('正在上传')} · {uploadingFile}</small>}
            {type === 'drafts' && editable && !hasContent && <small>{tr('先写标题、正文，或添加素材、附件。')}</small>}
            {material && kindField}
            <label className="tm-record-body">
              {tr(bodyLabel)}
              <textarea
                aria-label={tr(bodyLabel)}
                ref={input}
                rows={type === 'drafts' ? 10 : 5}
                value={body}
                readOnly={disabled}
                onFocus={() => { bodyVisited.current = true }}
                onChange={(e) => material ? fieldChange('body',e.target.value) : setBody(e.target.value)}
              />
            </label>
            {material && <MaterialConfirmation value={materialForm} field="body" confirm={confirmField} disabled={disabled}/>}
            {material && kind === 'prompt' && body && <button type="button" className="md-btn is-small"
              onClick={() => op.run(async () => {
                await navigator.clipboard.writeText(body)
                tell('已复制提示词正文')
              })}>{tr('复制提示词正文')}</button>}
            {makingId && <MakingChecks making={making} body={body}/>}
            {type === 'drafts' && attachments}
            {type === 'styles' && row?.data && <StyleCardDetails style={row.data} />}
          </div>
          <div className="tm-record-properties">
            {!material && kindField}
            <label>
              {tr('标签')}
              <input
                value={tags}
                readOnly={!editable && !canTag}
                placeholder={tr('用逗号分开')}
                onChange={(e) => {
                  setTags(e.target.value)
                  if (material && card.pending?.includes('tags')) confirmField('tags')
                }}
              />
            </label>
            {material && <MaterialConfirmation value={materialForm} field="tags" confirm={confirmField} disabled={disabled}/>}
            {type === 'artifacts' && (
              <label>
                {tr('短摘要')}
                <input
                  value={summary}
                  readOnly={!canTag && !editable}
                  onChange={(e) => setSummary(e.target.value)}
                />
              </label>
            )}
            {material && <>
              {row && <small>{tr('贡献者')} · {people.find(p => p.id === row.authorId)?.name || row.authorId} · v{row.version}</small>}
              {row && !row.data?.ideaSource && !src && !materialLink && !origin && <small>{tr('来源')} · {tr('成员直接创建')}</small>}
              {row && <MaterialFlags state={row.state} flags={row.flags}/>}
              <MaterialCard kind={materialType} value={materialForm} onChange={fieldChange} pending={card.pending}
                onConfirm={confirmField} settings={materialSettings} files={files} mode={editable?'edit':'view'}
                busy={op.busy} issue={cardIssue} fileSpecs={fileSpecs}
                onAssist={field=>op.run(()=>organizeMaterial(field))}/>
              {assistNotices.map(notice=><p key={notice} role="status">{tr(notice)}</p>)}
              {editable && <MaterialDuplicate duplicate={duplicate} disabled={op.busy} relate={useRelatedExperience}
                proceed={()=>op.run(()=>releaseMaterial(true))}
                open={()=>op.run(async()=>open({type:'materials',row:await request(base+'/materials/'+enc(duplicate.id))}))}/>}
              {materialUrl(materialLink) && materialUrl(materialLink) !== materialUrl(src?.url) &&
                <a href={materialUrl(materialLink)} target="_blank" rel="noreferrer">{tr('打开获取链接')}</a>}
              {editable && <>
                {row?.flags?.map(flag=><button type="button" key={flag.flag} className="md-btn is-small" disabled={disabled}
                  onClick={()=>op.run(async()=> {
                    const next=await write(endpoint+'/flags/clear','POST',{flag:flag.flag,version:row.version},crypto.randomUUID())
                    setRow(next)
                    refresh()
                  })}>{tr('确认仍可用')} · {tr(flag.flag==='stale'?'待更新':'疑似失效')}</button>)}
                <button type="button" className="md-btn is-small" disabled={disabled} onClick={() => chooseRelated(!choosingRelated)}>
                  {tr('选择关联素材')} · {related.length}
                </button>
                {choosingRelated && <fieldset>
                  <legend>{tr('关联素材')}</legend>
                  {relatedOptions.error && <p role="alert">{relatedOptions.error}</p>}
                  {relatedOptions.value?.items.filter(item => item.id !== row?.id && item.state!=='draft').map(item => <label key={item.id}>
                    <input type="checkbox" checked={related.includes(item.id)} disabled={disabled}
                      onChange={e => setRelated(e.target.checked ? [...related, item.id] : related.filter(id => id !== item.id))} /> {item.title}
                  </label>)}
                </fieldset>}
              </>}
              {row && <MaterialLinks base={base} row={row} open={next => { if (mayDiscardEdits()) open(next) }} />}
            </>}
            {type === 'ideas' && (
              <>
                <label>
                  {tr('短摘要')}
                  <input
                    value={summary}
                    readOnly={!editable}
                    onChange={(e) => setSummary(e.target.value)}
                  />
                </label>
                <label>
                  {tr('思路梳理')}
                  <textarea
                    rows={2}
                    value={notes}
                    readOnly={!editable}
                    onChange={(e) => setNotes(e.target.value)}
                  />
                </label>
                {!row && (
                  <label>
                    {tr('参考网址')}
                    <input type="url" value={link} onChange={(e) => setLink(e.target.value)} />
                  </label>
                )}
              </>
            )}
            {type === 'materials' && kind === 'plugin' && <>
              <label>解决什么问题<input value={purpose} readOnly={!editable} maxLength={1600} onChange={e => setPurpose(e.target.value)} /></label>
              <label>适用场景<input value={useCase} readOnly={!editable} maxLength={1600} onChange={e => setUseCase(e.target.value)} /></label>
              {src?.packageName && <a href={'https://www.npmjs.com/package/' + src.packageName} target="_blank" rel="noreferrer">npm · {src.packageName}</a>}
              {src?.repo && /^[\w.-]+\/[\w.-]+$/.test(src.repo) && <a href={'https://github.com/' + src.repo} target="_blank" rel="noreferrer">GitHub · {src.repo}</a>}
              {src?.releaseVersion && <small>来源标注版本 {src.releaseVersion}</small>}
            </>}
            {row?.data?.capture && <details><summary>素材出处与整理方式</summary>
              <p>{src.originalTitle} · {src.sourceName || src.platform}</p>
              <p>{({ 'ai-assisted': '收藏时使用了 AI 辅助整理', excerpt: '收藏时使用原文摘录', member: '由成员整理' })[row.data.capture.method]}</p>
              {row.data.capture.excerpt && <blockquote>{row.data.capture.excerpt}</blockquote>}
              {src.type === 'hot' && src.version && <small>来源快照 {src.version.slice(0,12)}</small>}
              {src.type === 'hot' && src.attribution && <p>出处　{src.attribution}</p>}
              {src.references?.length > 0 && <ul>{src.references.map((ref,i) =>
                <li key={i}><a href={safeUrl(ref.url)} target="_blank" rel="noreferrer">{ref.source} · {ref.title || ref.url}</a></li>)}</ul>}
              {src.reading?.observedAt && <small>复盘依据　{src.reading.metricLabel || src.reading.metric} · {src.reading.source} ·
                {' '}{new Date(src.reading.observedAt).toLocaleString('zh-CN', { timeZone: team.timezone || 'Asia/Shanghai' })}（{team.timezone || 'Asia/Shanghai'}）</small>}
              {src.type === 'review' && <button type="button" className="md-btn is-small" onClick={() => op.run(async () => {
                const sourceRow = await request(base + '/artifacts/' + enc(src.artifactId) + '/versions/' + enc(src.version))
                open({ type: 'artifacts', row: sourceRow, snapshot: true })
              })}>打开发布时的成品 v{src.version}</button>}
            </details>}
            {type === 'materials' && kind === 'image' && src?.type === 'hot' && safeUrl(src.image) &&
              <a href={safeUrl(src.image)} target="_blank" rel="noreferrer">查看来源配图（外部链接）</a>}
            <SourcePreview base={base} url={src?.url} snapshot={src} />
            {type === 'ideas' && ['hot', 'web'].includes(src?.type) && Object.hasOwn(src, 'readBy') &&
              <small>{tr(src.readBy === 'server' ? '原文由服务端读取' : src.readBy === 'member' ? '原文由你的宿主读取' : '原文未读取')}
                {src.excerpt && ' · ' + src.excerpt.length + ' 字'}</small>}
            {safeUrl(src?.url) && (
              <a href={safeUrl(src.url)} target="_blank" rel="noopener noreferrer">
                {tr('打开来源原文')}
              </a>
            )}
            {row?.data?.draft && (
              <small>
                {tr('来自一键创作 ')}
                {row.data.draft.id} · 作者 {row.data.draft.authorId} · v{row.data.draft.version}
              </small>
            )}
            {type === 'artifacts' && artifactSources.length > 0 && (
              <fieldset>
                <legend>{tr('用到的素材版本')}</legend>
                {artifactSources.map((m) => (
                  <button className="md-btn"
                    key={JSON.stringify([m.id, m.version, m.usage])}
                    onClick={() =>
                      op.run(async () => {
                        const source = await request(
                          base + '/materials/' + enc(m.id) + '/versions/' + enc(m.version)
                        )
                        open({ type: 'materials', row: source, snapshot: true })
                      })
                    }
                  >
                    {m.title || m.id} · v{m.version} · {tr(({ insert: '插入正文', attach: '加入稿件附件',
                      instruction: '作为写作要求', attachment: '成稿时带上附件', vision: '交视觉模型分析',
                      'image-reference': '作为参考图生图' })[m.usage] || '让 AI 参考')}
                  </button>
                ))}
              </fieldset>
            )}
            {row?.data?.origin && type === 'ideas' && <IdeaLineage row={row} base={base} people={people} open={open} />}
            {origin && type !== 'ideas' && (
              <small>
                {tr('来源　')}
                {origin.authorId || origin.author} · {origin.id || origin.ideaId}{' '}
                {origin.version ? '／版本 ' + origin.version : ''}
              </small>
            )}
            {type === 'drafts' && (
              <>
                <label>
                  {tr('本稿体裁')}
                  <select value={format} disabled={disabled} onChange={(e) => setFormat(e.target.value)}>
                    <option value="article">{tr('文章')}</option>
                    <option value="script">{tr('口播脚本')}</option>
                  </select>
                </label>
                <label>
                  {tr('本稿风格')}
                  <select value={shownStyle} disabled={disabled} onChange={(e) => setStyle(e.target.value)}>
                    <option value="">{tr('默认写法')}</option>
                    {styles.value?.items?.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.title}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  {tr('目标读者')}
                  <input value={audience} readOnly={disabled} onChange={(e) => setAudience(e.target.value)} />
                </label>
                <label>
                  {tr('创作角度')}
                  <input value={angle} readOnly={disabled} onChange={(e) => setAngle(e.target.value)} />
                </label>
                <label>
                  <input type="checkbox" disabled={disabled} checked={withImages} onChange={(e) => draw(e.target.checked)} />
                  {tr(' 生成画面')}
                </label>
                {withImages && (
                  <div className="tm-tools">
                    <label>
                      {tr('配图张数')}
                      <input
                        type="number"
                        disabled={disabled}
                        min="0"
                        max="4"
                        value={imageCount}
                        onChange={(e) => setImageCount(Math.min(4, Math.max(0, Number(e.target.value))))}
                      />
                    </label>
                    <label>
                      {tr('分镜数')}
                      <input
                        type="number"
                        disabled={disabled}
                        min="0"
                        max="12"
                        value={shotCount}
                        onChange={(e) => setShotCount(Math.min(12, Math.max(0, Number(e.target.value))))}
                      />
                    </label>
                  </div>
                )}
              </>
            )}
            {type !== 'drafts' && attachments}
          </div>
        </div>
        {type === 'ideas' && row?.data?.source?.type === 'hot' && !target.snapshot &&
          <HotIdeaNotes key={row.id} base={base} row={row} me={me} revision={revision} refresh={refresh} />}
        {type === 'artifacts' && row && !target.snapshot &&
          <ArtifactDelivery base={base} row={row} me={me} people={people} team={team} revision={revision} refresh={refresh}
            open={open} initialReturn={target.handoff} evaluationDue={target.evaluationDue} />}
        {material && row && row.state!=='draft' && <MaterialFeedback key={row.id + ':' + row.version} base={base} row={row}
          editable={editable} busy={op.busy} onTrial={setTrial} refreshParent={refresh} open={open} />}
        {enrichPath && (
          <div className="tm-tools">
            <span>
              AI 整理　
              {{
                queued: '排队中',
                running: '处理中',
                done: '完成',
                failed: '失败',
                cancelled: '已取消'
              }[enrich.value?.status] ||
                enrich.value?.status ||
                '尚无结果'}
            </span>
            <small>{enrich.value?.detail || enrich.error}</small>
            {!['queued', 'running'].includes(enrich.value?.status) && (
              <button className="md-btn"
                disabled={op.busy}
                onClick={() =>
                  op.run(async () => {
                    await write(enrichPath, 'POST', { version: row.version })
                    refresh()
                  })
                }
              >
                重新整理
              </button>
            )}
          </div>
        )}
        {row?.data?.production && (
          <section>
            <h3>{tr('本次成稿')}</h3>
            <p>{row.data.production.notice}</p>
            <p>{row.data.production.plan?.coverText}</p>
            <button className="md-btn"
              onClick={() =>
                op.run(async () => {
                  const f = row.data.production.assets?.find((a) => a.target === 'cover')?.file
                  await downloadCover(
                    {
                      src: f ? fileLink(f) : undefined,
                      text: row.data.production.plan?.coverText || title
                    },
                    title
                  )
                })
              }
            >
              {tr('下载封面（含大字）')}
            </button>
            <div className="tm-grid">
              {(row.data.production.assets || []).map((a,index) => (
                <article key={a.target} className="tm-tile">
                  <strong>{a.target}</strong>
                  {a.file && (
                    <>
                      <img alt={a.target} style={{ maxWidth: '100%' }} src={fileLink(a.file)} />
                      <a download={a.file.name} href={fileLink(a.file)+'?download=1'}>
                        {tr('下载图片')}
                      </a>
                    </>
                  )}
                  <p>{a.prompt}</p>
                  {a.error && <small>{a.error}</small>}
                  {makingId && a.status!=='original' && a.file && a.overlayText?.length>0 && <button type="button" className="md-btn" disabled={disabled}
                    onClick={()=>op.run(()=>overlayImage(a,index))}>叠加文字并加入附件</button>}
                  {type === 'drafts' && editable && a.status!=='original' && (!makingId || making?.format==='post') && (
                    <button className="md-btn"
                      disabled={op.busy || jobPending || resultReady}
                      onClick={() =>
                        op.run(async () => {
                          const task = await write(
                            base + '/generations/' + enc(row.data.production.jobId) + '/regenerate',
                            'POST',
                            { target: a.target, version:row.version }
                          )
                          setJob(task.id)
                          refresh()
                        })
                      }
                    >
                      {tr('重画这张')}
                    </button>
                  )}
                </article>
              ))}
            </div>
          </section>
        )}
        {type === 'artifacts' && row && !target.snapshot && (
          <ArtifactReceipts base={base} artifactId={row.id} revision={revision}
            zone={team.timezone || 'Asia/Shanghai'} />
        )}
        {publishing && (
          <div ref={publication} onChangeCapture={() => { publicationEdited.current = true }}>
            <PublishForm base={base} artifact={row} revision={revision} localDemo={localDemo} initialSchedule={target.scheduledAt} openAccounts={() => navigate('accounts')}
              done={({ scheduledAt }) => {
                refresh()
                if (localDemo) tell('演示任务已保存，可在「发布记录与排期」查看。')
                else tell(scheduledAt ? '已保存排期，到时将由后台发送。' : '已加入发送队列，可在「发布记录与排期」查看平台结果。')
                close()
              }} />
          </div>
        )}
      </div>
      <aside className="tm-record-rail">
        {row && <div className="md-idea-card tm-record-byline">
          <strong>{row.title || tr('未命名')}</strong>
          <small>{people.find(person=>person.id===row.authorId)?.name || row.authorId} · {new Date(row.firstPublishedAt || row.createdAt).toLocaleString()} · v{row.version}</small>
        </div>}
        <footer className="tm-record-actions">
          {legacyPublishing && row && !target.snapshot && type === 'artifacts' && !row.data?.making && !row.data?.handoff?.external && (
            <button type="button" className="tm-main md-btn is-primary"
              onClick={() => {
                if (publishing) publication.current?.querySelector('select')?.focus()
                else publish(true)
              }}>
              {tr(publishing ? '查看发布预览' : '发布或排期')}
            </button>
          )}
          {canTag && (
            <button className="md-btn"
              disabled={op.busy}
              onClick={() =>
                op.run(async () => {
                  await write(endpoint, 'PATCH', {
                    version: row.version,
                    tags: tagsFrom(tags),
                    data: { summary }
                  })
                  refresh()
                  close()
                })
              }
            >
              {tr('保存标签和摘要')}
            </button>
          )}
          {editable && (
            <button
              className={type === 'drafts' ? 'md-btn' : 'tm-main md-btn is-primary'}
              disabled={op.busy || !hasContent}
              onClick={() =>
                op.run(material ? saveMaterial : async () => {
                  await save(true)
                  tell('已保存')
                  close()
                })
              }
            >
              {type === 'drafts' ? tr('保存草稿') : tr('保存') + tr(labels[type])}
            </button>
          )}
          {editable && material && row?.state!=='published' &&
            <button type="button" className="md-btn" disabled={op.busy || !hasContent}
              onClick={()=>op.run(()=>releaseMaterial())}>{tr('发布')}</button>}
          {row && !target.snapshot && <SetAsideButton {...{type,row,me,team,endpoint,op,refresh,close,tell}} />}
          {row && !target.snapshot && type === 'ideas' && (
            <button className="md-btn" disabled={op.busy} onClick={() => op.run(makeDraft)}>
              {tr('开始创作')}
            </button>
          )}
          {row && type === 'ideas' && <button type="button" className="md-btn" disabled={op.busy || !!row.archivedAt}
            onClick={() => {
              if (Object.keys(values).some(key => values[key] !== savedValues.current[key])) {
                tell('先保存当前灵感的修改，再整理为素材。')
                return
              }
              setConverting(true)
            }}>{tr('AI 辅助整理为素材')}</button>}
          {row && !target.snapshot && ['ideas', 'materials'].includes(type) && row.authorId !== me.id && (
            <button className="md-btn" disabled={op.busy} onClick={() => op.run(copy)}>
              {tr('加入我的')}
              {tr(labels[type])}
            </button>
          )}
          {row && type === 'styles' && (
            <button className="md-btn"
              disabled={op.busy}
              onClick={() =>
                op.run(async () => {
                  await write(base + '/preferences', 'PUT', { data: { styleId: row.id } })
                  refresh()
                  tell('已设为个人默认风格')
                  close()
                })
              }
            >
              {tr('用这个写')}
            </button>
          )}
          {type === 'drafts' && editable && (
            <>
              {!makingId && <button className="md-btn" disabled={op.busy || !hasContent || jobPending || resultReady || (row && !savedJob.value && !savedJob.error)} onClick={() => op.run(generate)}>
                <Icon name="spark" size={15} />{tr(submittingGeneration ? '正在提交生成任务…' : 'AI 帮我写初稿')}
              </button>}
              {activeJob && <div className="tm-draft-task" role="status" data-status={jobStatus}>
                <strong>{tr(({ queued: '等待我的模型处理', running: '正在生成', done: resultReady ? '已完成' : '生成结果已载入', failed: '生成失败', cancelled: '已取消' })[jobStatus] || '正在读取…')}</strong>
                {task?.detail && jobStatus !== 'cancelled' && <small>{tr(task.detail === '等待本人模型上线处理'
                  ? '请打开工作台，在「我的 AI」选择工作区。' : task.detail)}</small>}
                {jobState.error && <small>{jobState.error}</small>}
                {resultReady && <button type="button" className="md-btn" disabled={op.busy}
                  onClick={() => op.run(readGeneration)}>{tr('查看生成稿')}</button>}
                {jobPending && <button type="button" className="md-btn" disabled={op.busy}
                  onClick={() => op.run(async () => {
                    await write(base + '/generations/' + enc(activeJob) + '/cancel', 'POST', {})
                    updateJob()
                  })}>{tr('取消生成')}</button>}
              </div>}
              {op.error && <p role="alert">{op.error}</p>}
              {row && (
                <button className="md-btn" disabled={op.busy} onClick={() => op.run(discussDraft)}
                  title={tr('选中一段正文，可在对话中改写这一段。')}>
                  {tr('在对话中讨论这篇稿')}
                </button>
              )}
              {makingId ? <>
                {(making?.stage==='editing' || finalAttempt.current?.payload) && <button className="tm-main md-btn is-primary tm-draft-primary"
                  disabled={op.busy||!hasContent||jobPending||resultReady}
                  onClick={()=>op.run(()=>returnMaking())}>回传成品</button>}
                {!blankMaking && <button className="md-btn" disabled={op.busy||jobPending||resultReady||!making?.version}
                  onClick={()=>op.run(()=>exportMaking())}>导出为接管包</button>}
                {making?.format==='post' && row.data.production?.notice && <button className="md-btn"
                  disabled={op.busy||jobPending||resultReady} onClick={()=>op.run(()=>exportMaking(true))}>改为生成图片接管包</button>}
              </> : <>
              <button className="tm-main md-btn is-primary tm-draft-primary" disabled={op.busy || !hasContent}
                onClick={() => op.run(() => archive(true))}>
                {tr('定稿并选择发布')}
              </button>
              <button className="md-btn" disabled={op.busy || !hasContent} onClick={() => op.run(() => archive(false))}>
                {tr('仅保存为团队成品')}
              </button></>}
            </>
          )}
          {row && !target.snapshot && ['artifacts', 'drafts'].includes(type) && (
            <>
              <button className="md-btn"
                disabled={op.busy}
                onClick={() =>
                  op.run(async () => {
                    const result = await write(host + '/export', 'POST', {
                      teamId: team.id,
                      collection: type,
                      id: row.id
                    })
                    tell('已导出到 ' + result.path)
                    close()
                  })
                }
              >
                {tr('导出到本机文件夹')}
              </button>
              <button className="md-btn" onClick={downloadText}>{tr('下载正文')}</button>
              <button className="md-btn" onClick={() => op.run(() => navigator.clipboard.writeText(body))}>
                {tr('复制正文')}
              </button>
            </>
          )}
        </footer>
      </aside>
      </>}
      {making?.linkPrompt==='pending' && <MakingLinkPrompt base={base} flow={making} onDone={next=>{
        setMaking(next)
        if (returnAfterPrompt) { setReturnAfterPrompt(false); op.run(()=>returnMaking(next)) }
      }}/>}
    </section>
  )
}

function ArtifactReceipts({ base, artifactId, revision, zone }) {
  const receipts = useResource(base + '/deliveries?artifactId=' + enc(artifactId), revision, 15000)
  const deliveries = receipts.value?.items?.filter((d) => d.artifactId === artifactId)
  return (
    <section>
      <h3>{tr('这篇作品的发布记录')}</h3>
      {receipts.error ? (
        <p role="alert">{receipts.error}</p>
      ) : !deliveries ? (
        <p>{tr('正在读取…')}</p>
      ) : !deliveries.length ? (
        <p>{tr('这篇作品还没有发布记录。')}</p>
      ) : (
        <div className="tm-list">
          {deliveries.map((d) => (
            <article key={d.id}>
              <strong>
                {d.platform} · {d.label || d.targetId} · {tr(deliveryStates[d.status] || d.status)}
              </strong>
              <small>
                {tr('负责人')}　{d.ownerId} · {tr('发布到')}　{d.targetId} · v{d.artifactVersion}
              </small>
              <span>
                {tr('实际发送时间')}　
                {d.actualAt ? new Date(d.actualAt).toLocaleString(undefined, { timeZone: zone }) : '—'}
              </span>
              <span>
                {tr('外部帖子或消息编号')}　
                {d.receipt?.ids?.filter((v) => v && String(v) !== '0').join('、') || '—'}
              </span>
              {d.receipt?.mediaGroupId && (
                <small>
                  {tr('媒体组编号')}　{d.receipt.mediaGroupId}
                </small>
              )}
              {d.detail && <p>{d.detail}</p>}
            </article>
          ))}
        </div>
      )}
    </section>
  )
}


function MakingChecks({making,body}) {
  const plan=making?.plan?.t5
  const words=textLength(body)
  return <details>
    <summary>检查</summary>
    <p>字数：{words}{plan && ' · 方案目标 '+plan.length}</p>
    {plan?.facts?.length>0 && <fieldset><legend>事实与出处</legend>
      {plan.facts.map((fact,index)=><p key={index}>{fact.text} · {[fact.evidence].flat().map(ref=>typeof ref==='string'?ref:ref.id).join('、')}</p>)}
      <small>请逐条核对正文中的产品事实是否有资料支持。</small></fieldset>}
    <p>避免的写法：核对需求中列出的禁用词和写法。</p>
    {plan?.rulesApplied?.length>0 && <fieldset><legend>规则落实</legend>
      {plan.rulesApplied.map((rule,index)=><p key={index}>{rule.rule} · {rule.how}</p>)}</fieldset>}
  </details>
}
