import React from 'react'
import { materialCategories, materialTemplates, materialUrl } from '../src/material-library.js'
import { enc, request, tagsFrom, useLongOperation, useOperation, useResource, write } from './teamApi.js'
import { MaterialCard, MaterialConfirmation, MaterialDuplicate, changeMaterialField,
  confirmMaterialField, materialIssue, materialPayload, useMaterialSettings } from './teamMaterialCard.jsx'
import { tr } from './teamLocale.js'
import { EvaluationCounts } from './teamEvaluation.jsx'

const fileId = file => typeof file === 'string' ? file : file.id

export function MaterialFeedback({ base, row, editable, busy, onTrial, refreshParent, open }) {
  const endpoint = base + '/materials/' + enc(row.id)
  const [revision, refresh] = React.useReducer(n => n + 1, 0)
  const feedback = useResource(endpoint + '/reviews', revision, 12000)
  const [body, setBody] = React.useState('')
  const [restricted, setRestricted] = React.useState(false)
  const [selected, setSelected] = React.useState([])
  const [notice, setNotice] = React.useState('')
  const retry = React.useRef(null)
  const op = useOperation()
  const locked = busy || op.busy
  async function send() {
    retry.current ??= { key: crypto.randomUUID(), body, restricted, version: row.version }
    const { key, ...payload } = retry.current
    try {
      await write(endpoint + '/feedback', 'POST', payload, key)
    } catch (error) {
      if (error.status >= 400 && error.status < 500) retry.current = null
      throw error
    }
    retry.current = null
    setBody('')
    setRestricted(false)
    refresh()
  }
  return <fieldset className="tm-material-feedback">
    <legend>{tr('大家的评价')}</legend>
    <EvaluationCounts counts={feedback.value?.counts} />
    {feedback.value?.items.map(entry => <article key={entry.source.kind + ':' + entry.source.id}>
      <small>{entry.author} · {new Date(entry.createdAt).toLocaleDateString('zh-CN')}
        {entry.source.kind === 'feedback' ? tr(' · 素材心得') : tr(' · 来自制作')}
        {entry.restricted && ' · 受限文字'}{entry.materialVersion && ' · v' + entry.materialVersion}</small>
      <p className="tm-prewrap">{entry.body}</p>
      {entry.artifact && <button className="md-btn is-small" type="button" disabled={locked} onClick={() => op.run(async () => {
        const artifact = await request(base + '/artifacts/' + enc(entry.artifact.id))
        open({type:'artifacts',row:artifact})
      })}>{entry.artifact.title}</button>}
      {editable && entry.source.kind === 'feedback' && <label><input type="checkbox" disabled={locked} checked={selected.includes(entry.source.id)}
        onChange={e => setSelected(e.target.checked ? [...selected, entry.source.id] : selected.filter(id => id !== entry.source.id))} />
        {tr('用于整理试法')}</label>}
    </article>)}
    {feedback.value?.items.length === 0 && <p className="md-muted">{tr('还没有心得。')}</p>}
    <label>{tr('留下实际使用心得')} · v{row.version}
      <textarea rows={3} value={body} maxLength={6000} readOnly={locked || !!retry.current}
        onChange={e => setBody(e.target.value)} />
    </label>
    <label><input type="checkbox" checked={restricted} disabled={locked || !!retry.current}
      onChange={event => setRestricted(event.target.checked)} />{tr('仅作者和管理员可见')}</label>
    <div className="tm-tools">
      <button type="button" className="md-btn" disabled={!body.trim() || locked}
        onClick={() => op.run(send)}>{tr(retry.current ? '重试提交心得' : '发表心得')}</button>
      {editable && <button type="button" className="md-btn" disabled={!selected.length || locked}
        onClick={() => op.run(async () => {
          const result = await write(endpoint + '/organize-feedback', 'POST', { version: row.version, feedbackIds: selected })
          onTrial(result.trial)
          setNotice(tr('已填入试法，请核对后保存。'))
          refreshParent()
        })}>{tr('让 AI 整理')}</button>}
    </div>
    {op.busy && <small role="status">{tr('处理中…')}</small>}
    {notice && <p role="status">{notice}</p>}
    {(op.error || feedback.error) && <p role="alert">{op.error || feedback.error}</p>}
  </fieldset>
}

function entryKey(value) {
  const href=materialUrl(value)
  return href ? href.split('#')[0] : ''
}

export function IdeaMaterials({ base, idea, close, refresh, revision, open }) {
  const source = idea.data?.source || {}
  const url = materialUrl(source.url)
  const files = (idea.data?.attachments || []).filter(file => fileId(file))
  const images = files.filter(file => file?.type?.startsWith('image/'))
  const externalImage = materialUrl(source.image)
  const [analyze, setAnalyze] = React.useState([])
  const [items, setItems] = React.useState([])
  const [evidence, setEvidence] = React.useState(null)
  const start = React.useRef(null)
  const attempts = React.useRef(new Map())
  const settings = useMaterialSettings(base)
  const catalog = useResource(base + '/materials?library=1', revision)
  const existing = useResource(base + '/materials?ideaId=' + enc(idea.id), revision)
  const suggestions = useLongOperation()
  const op = useOperation()
  React.useEffect(() => { start.current?.focus() }, [])
  function make(form, record = null) {
    return { id:record?.id ?? crypto.randomUUID(), form, record, selected:false, dirty:false }
  }
  function add({kind='experience',title='',body='',url='',attachments=[]}) {
    const form = {kind,title,body,tags:[],data:{untested:true,materialUrl:url,summary:'',trial:'',attachments,
      card:{source:{origin:'original'},fields:{},pending:[]}}}
    setItems(previous=>[...previous,{...make(form),dirty:true}])
  }
  React.useEffect(() => {
    if (!existing.value) return
    setItems(previous=>[...previous,...existing.value.items.filter(row=>row.state==='draft' &&
      !previous.some(item=>item.id===row.id)).map(row=>make(row,row))])
  }, [existing.value])
  const update = (id, patch) => setItems(previous => previous.map(item => item.id === id ? { ...item, ...patch } : item))
  const formChange = (item, form) => update(item.id,{form,dirty:true,issue:null})
  function fieldChange(item,key,value) {
    formChange(item,changeMaterialField(item.form,key,value))
  }
  function changeKind(item,kind,related) {
    const form=item.form, card=form.data.card
    formChange(item,{...form,kind,data:{...form.data,...(related && {relatedMaterials:related}),card:{
      ...card,fields:{},defaultUsage:'',pending:(card.pending ?? []).filter(key=>key!=='defaultUsage'&&!key.startsWith('fields.'))
    }}})
    update(item.id,{duplicate:null})
  }
  async function suggest() {
    try {
      const result = await suggestions.run(base + '/ideas/' + enc(idea.id) + '/material-suggestions', {
        version: idea.version, imageIds: analyze
      })
      setEvidence(result)
      setItems(previous=>[...previous,...result.drafts.filter(row=>!previous.some(item=>item.id===row.id)).map(row=>make(row,row))])
      if (!result.drafts.length && !items.some(item=>!item.saved)) add({title:idea.title,url})
      refresh()
    } catch (error) {
      if (!items.some(item=>!item.saved)) add({title:idea.title,url})
      throw error
    }
  }
  async function publishOne(item, allowDuplicate = false) {
    const existingAttempt=attempts.current.get(item.id)
    const issue=!existingAttempt && materialIssue(item.form,settings,item.record)
    if (issue) {
      update(item.id,{issue})
      throw Error(issue.message)
    }
    const attempt=existingAttempt ?? { saveKey:crypto.randomUUID(),publishKey:crypto.randomUUID(),record:item.dirty?null:item.record }
    attempts.current.set(item.id,attempt)
    const collection=base+'/materials'
    try {
      if (!attempt.record) {
        const payload=materialPayload(item.form)
        if (item.record) {
          attempt.record=await write(collection+'/'+enc(item.record.id),'PATCH',{...payload,version:item.record.version},attempt.saveKey)
        } else {
          attempt.record=await write(collection+'/drafts','POST',{
            ...payload,ideaSource:{id:idea.id,version:idea.version}
          },attempt.saveKey)
        }
        update(item.id,{record:attempt.record})
      }
      const saved=await write(collection+'/'+enc(attempt.record.id)+'/publish','POST',
        {version:attempt.record.version,allowDuplicate},attempt.publishKey)
      attempts.current.delete(item.id)
      update(item.id,{saved,dirty:false,duplicate:null})
      refresh()
    } catch(error) {
      if (error.status >= 400 && error.status < 500) {
        attempts.current.delete(item.id)
        update(item.id,{...(attempt.record && {record:attempt.record,dirty:false}),
          ...(error.duplicate && {duplicate:error.duplicate}),
          ...(error.field && {issue:{field:error.field,message:error.message}})})
      }
      throw Error(item.form.title+'：'+error.message+'。已保存项见下方，重试会继续剩余条目。')
    }
  }
  async function publish() {
    for (const item of items.filter(item=>item.selected&&!item.saved)) await publishOne(item)
  }
  function closeDraft() {
    if (!items.some(item=>item.dirty&&!item.saved) || window.confirm(tr('放弃当前未保存的修改？'))) close()
  }
  const selected = items.filter(item=>item.selected&&!item.saved)
  return <div className="tm-record-page tm-material-conversion" onKeyDown={event => {
    if (event.key === 'Escape' && !op.busy) {
      event.preventDefault()
      closeDraft()
    }
  }}>
    <h3 ref={start} tabIndex={-1}>{tr('AI 辅助整理为素材')}</h3>
    <p>{tr('来源灵感')} · {idea.title} · v{idea.version}</p>
    {url && <a href={url} target="_blank" rel="noreferrer">{tr('打开来源原文')}</a>}
    {url && !evidence && <small>{tr('原文尚未核对')}</small>}
    <p>{tr('勾选要发布的素材与附件。队友只会看到你确认发布的内容。')}</p>
    <div className="tm-tools">
      <button type="button" className="md-btn" disabled={op.busy} onClick={() => op.run(suggest)}>{tr('用我的 AI 提议候选')}</button>
      <button type="button" className="md-btn" disabled={op.busy} onClick={()=>add({title:idea.title,body:idea.body||idea.data?.summary||'',url})}>
        {tr('从灵感手工填写')}</button>
    </div>
    {evidence?.evidence.length > 0 && <p>{tr('本次整理使用')} · {evidence.evidence.map(tr).join('、')}</p>}
    {evidence?.readBy && <small>{tr(evidence.readBy==='server'?'原文由服务端读取':'原文由你的宿主读取')}</small>}
    {materialUrl(evidence?.checkedUrl) && <a href={materialUrl(evidence.checkedUrl)} target="_blank" rel="noreferrer">
      {tr('查看本次读取的原文来源')}</a>}
    {evidence?.notices.map(notice => <p key={notice} role="status">{tr(notice)}</p>)}
    {(images.length > 0 || externalImage) && <fieldset>
      <legend>{tr('来源图片')}</legend>
      {images.map(file => <div key={file.id} className="tm-attachment">
        <img src={base + '/files/' + enc(file.id)} alt={file.name} />
        <label><input type="checkbox" checked={analyze.includes(file.id)}
          disabled={op.busy || (!analyze.includes(file.id) && analyze.length >= 4)}
          onChange={e => setAnalyze(e.target.checked ? [...analyze, file.id] : analyze.filter(id => id !== file.id))} />
          {tr('用来帮助分析')} · {file.name}</label>
        <button type="button" className="md-btn is-small" disabled={op.busy}
          onClick={() => add({ kind: 'file', title: file.name, attachments: [file] })}>{tr('另存成独立图片素材')}</button>
      </div>)}
      {externalImage && <div className="tm-tools">
        <a href={externalImage} target="_blank" rel="noreferrer">{tr('查看来源配图（外部链接）')}</a>
        <button type="button" className="md-btn is-small" disabled={op.busy} onClick={() =>
          add({ kind: 'file', title: idea.title + ' · ' + tr('来源配图'), url: externalImage })}>{tr('另存为图片链接')}</button>
      </div>}
    </fieldset>}
    {items.map((item, index) => {
      const disabled = op.busy || attempts.current.has(item.id)
      const form=item.form
      const attachments=form.data.attachments ?? []
      const selectedFiles=attachments.map(fileId)
      const link=entryKey(form.data.materialUrl)
      const duplicate=item.duplicate || (['skill','plugin'].includes(form.kind) && link && catalog.value?.items.find(record=>
        record.state!=='draft' && record.id!==item.record?.id && entryKey(record.data?.materialUrl||record.data?.source?.url)===link))
      const confirm=key=>formChange(item,confirmMaterialField(form,key))
      return <fieldset key={item.id} className="tm-material-candidate">
        <legend>{tr('候选素材')} {index + 1}</legend>
        {item.saved ? <details>
          <summary>{tr('已保存')} · {item.saved.title}</summary>
          <p className="tm-prewrap">{item.saved.body}</p>
        </details> : <>
          <label><input type="checkbox" disabled={disabled} checked={item.selected}
            onChange={e => update(item.id, { selected: e.target.checked })} /> {tr('发布这条素材')}</label>
          <label>{tr('分类')}<select disabled={disabled} value={form.kind} onChange={e => changeKind(item,e.target.value)}>
            {materialCategories.map(([kind, label]) => <option key={kind} value={kind}>{tr(label)}</option>)}
          </select></label>
          <label>{tr('素材名称')}<input value={form.title} maxLength={1500} readOnly={disabled}
            onChange={e => fieldChange(item,'title',e.target.value)} /></label>
          <MaterialConfirmation value={form} field="title" confirm={confirm} disabled={disabled}/>
          <label>{tr(materialTemplates[form.kind].body)}<textarea rows={4} value={form.body} maxLength={24000}
            readOnly={disabled} onChange={e => fieldChange(item,'body',e.target.value)} /></label>
          <MaterialConfirmation value={form} field="body" confirm={confirm} disabled={disabled}/>
          <MaterialCard kind={form.kind} value={form} onChange={(key,value)=>fieldChange(item,key,value)}
            pending={form.data.card.pending} onConfirm={confirm} settings={settings} files={attachments}
            mode="edit" busy={disabled} issue={item.issue}/>
          <label>{tr('标签')}<input defaultValue={(form.tags ?? []).join('，')} readOnly={disabled}
            onChange={e => fieldChange(item,'tags',tagsFrom(e.target.value))} /></label>
          <MaterialConfirmation value={form} field="tags" confirm={confirm} disabled={disabled}/>
          <small>{tr('来源灵感')} · {idea.title}</small>
          {files.length > 0 && <details><summary>{tr('选择示例附件')} · {attachments.length}</summary>
            {files.map(file => {
              const id = fileId(file)
              return <label key={id}><input type="checkbox" disabled={disabled} checked={selectedFiles.includes(id)}
                onChange={e => formChange(item,{...form,data:{...form.data,attachments:e.target.checked?[...attachments,file]:
                  attachments.filter(selected=>fileId(selected)!==id)}})} /> {file.name || id}</label>
            })}
          </details>}
          <MaterialDuplicate duplicate={duplicate} disabled={disabled}
            open={()=>op.run(async()=>open({type:'materials',row:await request(base+'/materials/'+enc(duplicate.id))}))}
            relate={()=>changeKind(item,'experience',[duplicate.id])}
            proceed={()=>op.run(()=>publishOne(item,true))}/>
        </>}
      </fieldset>
    })}
    {op.error && <p role="alert">{op.error}</p>}
    {op.busy && <p role="status">{tr('处理中…')}</p>}
    <div className="tm-tools tm-material-conversion-actions">
      <button type="button" className="md-btn" disabled={op.busy} onClick={closeDraft}>{tr('返回灵感')}</button>
      <button type="button" className="md-btn is-primary" disabled={op.busy || !selected.length}
        onClick={() => op.run(publish)}>{tr('确认发布已选素材')} · {selected.length}</button>
    </div>
  </div>
}

export function MaterialLinks({ base, row, open }) {
  const op = useOperation()
  const [showVersions, setShowVersions] = React.useState(false)
  const origin = row.data?.ideaSource
  const related = row.data?.relatedMaterials || []
  const get = (type, id, version) => op.run(async () => {
    const current = await request(base + '/' + type + '/' + enc(id))
    const item = version && current.version !== version ? await request(
      base + '/' + type + '/' + enc(id) + '/versions/' + enc(version)) : current
    open({ type, row: item, snapshot: current !== item })
  })
  const state = useResource(related.length ? base + '/materials?library=1' : '', row.version)
  const versions = useResource(showVersions ? base + '/materials/' + enc(row.id) + '/versions' : '', row.version)
  const rows = state.value?.items || []
  return <>
    {origin && <button type="button" className="md-btn is-small" disabled={op.busy}
      onClick={() => get('ideas', origin.id, origin.version)}>{tr('打开来源灵感')} · v{origin.version}</button>}
    {related.length > 0 && <fieldset><legend>{tr('关联素材')}</legend>
      {related.map(id => <button key={id} type="button" className="md-btn is-small" disabled={op.busy}
        onClick={() => get('materials', id)}>{rows.find(item => item.id === id)?.title || tr('查看关联素材')}</button>)}
    </fieldset>}
    <details onToggle={event => setShowVersions(event.currentTarget.open)}>
      <summary>{tr('素材版本')}</summary>
      {versions.error ? <p role="alert">{versions.error}</p> : versions.value ?
        <div className="tm-tools">{versions.value.items.map(version =>
          <button key={version} type="button" className="md-btn is-small" disabled={op.busy || version === row.version}
            onClick={() => get('materials', row.id, version)}>v{version}</button>)}</div> : <small>{tr('正在读取…')}</small>}
    </details>
    {op.error && <p role="alert">{op.error}</p>}
  </>
}
