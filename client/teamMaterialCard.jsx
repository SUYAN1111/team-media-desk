import React from 'react'
import { allowedUsages, defaultSceneTags, productFormats, usageLabels } from '../src/capability-rules.js'
import { materialCategory, materialFieldsFor, materialProblem, materialTemplates, materialValue, withMaterialFields,
  workflowStepFields } from '../src/material-library.js'
import { enc, useLongOperation, useResource, write } from './teamApi.js'
import { tr } from './teamLocale.js'

const keys = ['summary','materialUrl','formats','scenes','channels','sceneNote','notFor','defaultUsage','source.origin']
const sourceKeys = ['source.url','source.license','source.commercial']
const referenceDetails = (kind, files) => Object.fromEntries(allowedUsages(kind,files).map(key=>[key,usageLabels[key]]))
const has = (value, field) => value.data?.card?.pending?.includes(field)
const optional = new Set(['channels','sceneNote','notFor','source.origin'])

export function useMaterialSettings(base, enabled = true) {
  const { value } = useResource(enabled ? base + '/settings/capability' : '')
  return { sceneTags:value?.sceneTags ?? defaultSceneTags }
}

export function confirmMaterialField(form, field) {
  const card = form.data?.card ?? {}
  return { ...form, data:{...form.data, card:{...card,pending:(card.pending ?? []).filter(key=>key!==field)}} }
}

export function changeMaterialField(form, field, value) {
  return confirmMaterialField(withMaterialFields(form,{[field]:value}),field)
}

export function materialIssue(form, settings, previous) {
  return materialProblem({
    kind:materialCategory(form.kind),title:form.title,body:form.body,summary:form.data?.summary,
    card:form.data?.card,url:form.data?.materialUrl,files:form.data?.attachments,untested:form.data?.untested
  }, { ...settings, previousTags: previous?.data?.card?.state === 'draft' ? undefined : previous?.data?.card })
}

export function materialPayload(form, assistIds = []) {
  const { state, aiRunId, fields, ...card } = form.data?.card ?? {}
  const { specs, linkOnly, skillSource, ...editable } = fields ?? {}
  return {
    title:form.title,body:form.body,kind:materialCategory(form.kind),tags:form.tags,
    data:{
      summary:form.data?.summary ?? '',materialUrl:form.data?.materialUrl ?? '',trial:form.data?.trial ?? '',
      untested:form.data?.untested !== false,attachments:form.data?.attachments ?? [],
      relatedMaterials:form.data?.relatedMaterials ?? [],card:{...card,fields:editable},
      ...(form.data?.plugin && {plugin:form.data.plugin})
    },
    ...(assistIds.length && {assistIds})
  }
}

export function useMaterialSave(base, accept) {
  const attempt = React.useRef(null)
  async function send() {
    const { endpoint, method, payload, key } = attempt.current
    try {
      const saved = await write(endpoint,method,payload,key)
      attempt.current = null
      accept(saved)
      return saved
    } catch (error) {
      if (error.status >= 400 && error.status < 500) attempt.current = null
      throw error
    }
  }
  return async (form, row, assistIds = []) => {
    const endpoint = base + '/materials' + (row ? '/' + enc(row.id) : '/drafts')
    const payload = {...materialPayload(form,assistIds), ...(row && {version:row.version})}
    const signature = JSON.stringify([endpoint,payload])
    attempt.current ??= {signature,payload,endpoint,key:crypto.randomUUID(),method:row?'PATCH':'POST'}
    const current = attempt.current
    const saved = await send()
    if (current.signature === signature) return saved
    const address = base + '/materials/' + enc(saved.id)
    const rebased = {...payload,version:saved.version}
    delete rebased.assistIds
    attempt.current = {
      signature:JSON.stringify([address,rebased]),payload:rebased,endpoint:address,key:crypto.randomUUID(),method:'PATCH'
    }
    return send()
  }
}

export function useMaterialPublish(base, accept) {
  const attempt = React.useRef(null)
  return async (row, allowDuplicate = false) => {
    const signature = JSON.stringify([row.id,row.version,allowDuplicate])
    if (attempt.current?.signature !== signature) attempt.current = {signature,key:crypto.randomUUID()}
    try {
      const saved = await write(base + '/materials/' + enc(row.id) + '/publish','POST',
        {version:row.version,allowDuplicate},attempt.current.key)
      attempt.current = null
      accept(saved)
      return saved
    } catch (error) {
      if (error.status >= 400 && error.status < 500) attempt.current = null
      throw error
    }
  }
}

export function useMaterialAssist(base) {
  const operation = useLongOperation()
  return {
    ...operation,
    run:(row,field)=>operation.run(base + '/materials/' + enc(row.id) + '/assist',{version:row.version,...(field && {field})})
  }
}

export function MaterialConfirmation({ value, field, confirm, disabled }) {
  return has(value,field) && <div className="tm-tools">
    <small>{tr('AI 草拟·待确认')}</small>
    {!disabled && <button type="button" className="md-btn is-small" onClick={()=>confirm(field)}>{tr('确认')}</button>}
  </div>
}
export function MaterialFlags({ flags = [], state }) {
  const labels = [
    state === 'draft' && '草稿',state === 'incomplete' && '待补全',
    ...flags.map(flag=>flag.flag === 'stale' ? '待更新' : '疑似失效')
  ].filter(Boolean)
  return labels.length > 0 && <span className="md-chips">{labels.map(label=><span key={label}>{tr(label)}</span>)}</span>
}

function WorkflowSteps({ value, change, disabled }) {
  return <div className="tm-fields">
    {value.map((step,index)=><fieldset key={index}>
      <legend>{tr('步骤')} {index+1}</legend>
      {Object.entries(workflowStepFields).map(([key,label])=><label key={key}>{tr(label)}
        <input value={step[key] ?? ''} maxLength={12000} readOnly={disabled}
          onChange={event=>change(value.map((item,i)=>i===index?{...item,[key]:event.target.value}:item))}/></label>)}
      {!disabled && <button type="button" className="md-btn is-small" onClick={()=>change(value.filter((_,i)=>i!==index))}>{tr('移除')}</button>}
    </fieldset>)}
    {!disabled && value.length < 20 && <button type="button" className="md-btn is-small" onClick={()=>change([...value,{}])}>{tr('添加步骤')}</button>}
  </div>
}

export function MaterialCard({ kind, value, onChange, pending, onConfirm, settings, files, mode,
  onAssist, issue, busy = false, fileSpecs = [] }) {
  const definitions = materialFieldsFor(kind)
  const view = mode === 'view'
  const disabled = view || busy
  const keysForCard = [...keys, ...(materialValue(value,'source.origin')==='cited' ? sourceKeys : []),
    ...Object.keys(definitions).filter(key=>key.startsWith('fields.') && !definitions[key].generated &&
      (key!=='fields.skillBody' || materialValue(value,'fields.callable')==='work' || materialValue(value,key)))]
  const labelOf = key => key==='summary'?'用途':key==='materialUrl'?'获取链接或来源网址':definitions[key].label
  const selected = key => materialValue(value,key)
  const formatLabels = Object.fromEntries(Object.entries(productFormats).map(([key,spec])=>[key,spec.label]))
  const keysRequired = key => definitions[key].required || (!optional.has(key) && keys.includes(key) &&
    (key!=='materialUrl' || ['plugin','skill'].includes(kind))) ||
    (key==='fields.skillBody' && selected('fields.callable')==='work') || sourceKeys.includes(key)
  const change = (key, item) => onChange(key,item)
  const input = key => {
    const def = definitions[key], current = selected(key)
    if (def.type === 'steps') return <WorkflowSteps value={current ?? []} disabled={disabled} change={value=>change(key,value)}/>
    const options = key === 'defaultUsage' ? referenceDetails(kind,files) : def.options
    if (options) return <select value={current ?? ''} disabled={disabled} aria-label={tr(labelOf(key))}
      onChange={event=>change(key,event.target.value)}>
      <option value="">{tr('请选择')}</option>
      {Object.entries(options).map(([id,label])=><option key={id} value={id}>{tr(label)}</option>)}
    </select>
    const list = key === 'formats' ? formatLabels : ['scenes','channels'].includes(key)
      ? Object.fromEntries([...new Set([...(settings.sceneTags[key] ?? []),...(current ?? [])])].map(tag=>[tag,tag]))
      : undefined
    if (list) return <div className="tm-tools tm-material-choices" role="group" aria-label={tr(labelOf(key))}>{Object.entries(list).map(([id,label])=>
      <label key={id}><input type="checkbox" checked={(current ?? []).includes(id)} disabled={disabled} onChange={event=>
        change(key,event.target.checked ? [...(current ?? []),id] : current.filter(tag=>tag!==id))}/> {tr(label)}</label>)}</div>
    const props = { value:current ?? '',readOnly:disabled,maxLength:def.max ?? 12000,
      'aria-label':tr(labelOf(key)),onChange:event=>change(key,event.target.value) }
    return key==='summary' || key==='materialUrl' || key==='source.url' ? <input {...props} type={key==='summary'?'text':'url'}/>
      : <textarea {...props} rows={key==='fields.skillBody'?6:2}/>
  }
  const specs = fileSpecs.length ? fileSpecs : selected('fields.specs') ?? []
  const specText = spec => spec.width ? spec.width+' × '+spec.height : spec.seconds !== undefined ? spec.seconds+' 秒'
    : spec.pages ? spec.pages+' 页' : spec.layouts ? spec.layouts.map(layout=>layout.name+'（'+
      layout.placeholders.map(placeholder=>placeholder.type).join('、')+'）').join('、') : '未知'
  return <fieldset className="tm-fields tm-material-card">
    <legend>{tr('素材卡')}</legend>
    <small className="md-muted">{tr(materialTemplates[kind]?.hint || '')}</small>
    {onAssist && !view && <button type="button" className="md-btn is-small" disabled={disabled} onClick={()=>onAssist()}>{tr('AI 帮我填')}</button>}
    {keysForCard.map(key=><div key={key} className="md-field">
      <div>{tr(labelOf(key))} {keysRequired(key) && <small>{tr('必填')}</small>}</div>
      {input(key)}
      {issue?.field===key && <p role="alert">{issue.message}</p>}
      {(pending ?? []).includes(key) && <MaterialConfirmation value={value} field={key} confirm={onConfirm} disabled={disabled}/>}
      {!view && onAssist && key!=='fields.callable' && key!=='source.origin' && <button type="button" className="md-btn is-small"
        disabled={disabled} aria-label={tr('AI 补这一格')+' · '+tr(labelOf(key))} onClick={()=>onAssist(key)}>{tr('AI 补这一格')}</button>}
    </div>)}
    <label>{tr('可以怎么试')}<textarea rows={3} maxLength={6000} value={value.data?.trial ?? ''} readOnly={disabled}
      onChange={event=>change('trial',event.target.value)}/></label>
    <label><input type="checkbox" checked={value.data?.untested !== false} disabled={disabled}
      onChange={event=>change('untested',event.target.checked)}/> {tr('尚未亲测')}</label>
    {kind==='template' && !files?.length && value.data?.materialUrl && <small>{tr('这个模板只能以链接形式交给外部 AI')}</small>}
    {specs.length > 0 && <div><strong>{tr('文件规格')}</strong>
      {specs.map(spec=><p key={spec.id}>{spec.name} · {tr(specText(spec))}</p>)}</div>}
    {selected('fields.skillSource') && <small>{tr('Skill 全文来源')} · {selected('fields.skillSource').sha}</small>}
  </fieldset>
}

export function MaterialDuplicate({ duplicate, open, relate, proceed, disabled }) {
  if (!duplicate) return null
  return <div className="tm-tools">
    <span>{tr('团队已有相同获取入口的素材')} · {duplicate.title}</span>
    <button type="button" className="md-btn is-small" disabled={disabled} onClick={open}>{tr('查看已有素材')}</button>
    <button type="button" className="md-btn is-small" disabled={disabled} onClick={relate}>{tr('改存为关联经验')}</button>
    <button type="button" className="md-btn is-small" disabled={disabled} onClick={proceed}>{tr('继续发布，另存为新的用法')}</button>
  </div>
}
