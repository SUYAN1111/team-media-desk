import React from 'react'
import { allowedUsages, needsPackage, usageLabels } from '../src/capability-rules.js'
import { materialCategory } from '../src/material-library.js'
import { enc, request } from './teamApi.js'
import { tr } from './teamLocale.js'
import { Icon } from './ui.jsx'

const uses = {
  reference: '让 AI 参考',
  instruction: '作为写作要求',
  attachment: '成稿时带上附件',
  vision: '交视觉模型分析',
  'image-reference': '作为参考图生图'
}

export function DraftMaterials({ base, library, refs, setRefs, disabled, editable, run, apply, children, making }) {
  const [expanded, expand] = React.useState(false)
  const [query, search] = React.useState('')
  const [selection, select] = React.useState([])
  const list = (library.value?.items || []).filter(item=>!making || item.state!=='draft')
  const itemsById = new Map(list.map(item => [item.id, item]))
  const versions = new Map(refs.map(ref => [ref.id, ref.version]))
  const panelId = React.useId()
  const term = query.trim().toLocaleLowerCase()
  const matches = list.filter(item =>
    [item.title, item.body, item.authorId, ...(item.tags || [])].some(part => part?.toLocaleLowerCase().includes(term)))

  function toggle(item, checked) {
    select(chosen => checked
      ? [...chosen, { id: item.id, version: versions.get(item.id) || item.version }]
      : chosen.filter(entry => entry.id !== item.id))
  }
  async function useSelected(action) {
    const snapshots = await Promise.all(selection.map(({ id, version }) => {
      const item = itemsById.get(id)
      return item?.version === version ? item : request(base + '/materials/' + enc(id) + '/versions/' + enc(version))
    }))
    if (making) {
      const next=new Map(refs.map(ref=>[ref.id,ref]))
      for (const item of snapshots) {
        if (next.has(item.id)) continue
        const kind=materialCategory(item.kind)
        const roles=allowedUsages(kind,item.data?.attachments??[])
        if (roles.length) next.set(item.id,{id:item.id,version:item.version,title:item.title,usage:roles[0],usages:roles,
          external:needsPackage(making.format,[{...item,kind}]).length>0})
      }
      setRefs([...next.values()])
    } else apply(action, snapshots)
    select([])
    expand(false)
  }
  return <div className="tm-draft-materials">
    <div className="tm-tools">{editable && <button type="button" className="md-btn" aria-expanded={expanded} aria-controls={panelId}
      disabled={disabled} onClick={() => expand(!expanded)}>
      <Icon name="folder" />{tr('选用素材')}
    </button>}{children}</div>
    {expanded && <fieldset id={panelId} className="tm-material-picker" disabled={disabled}>
      <legend>{tr('从素材库选择')}</legend>
      <input type="search" value={query} aria-label={tr('搜索素材')} placeholder={tr('搜索素材')}
        onChange={e => search(e.target.value)} />
      <div className="tm-material-options">
        {matches.map(item => <label key={item.id}>
          <input type="checkbox" checked={selection.some(ref => ref.id === item.id)}
            onChange={e => toggle(item, e.target.checked)} />
          <span>{item.title} <small>· {item.authorId} · v{versions.get(item.id) || item.version}</small></span>
        </label>)}
        {library.error ? <p role="alert">{library.error}</p> : !library.value ? <small>{tr('正在读取…')}</small>
          : !matches.length && <small>{tr(term ? '没有匹配的素材。' : '没有可选素材。')}</small>}
      </div>
      <div className="tm-tools">
        {(making?[['choose','加入本次选材']]:[['insert', '插入正文'], ['attach', '加入稿件附件'], ['reference', uses.reference], ['instruction', uses.instruction]])
          .map(([action, label]) => <button key={action} type="button" className="md-btn is-small"
            disabled={!selection.length || disabled} onClick={() => run(() => useSelected(action))}>{tr(label)}</button>)}
      </div>
    </fieldset>}
    {refs.length > 0 && <fieldset className="tm-draft-references">
      <legend>{making?'本次选材':tr('本稿使用的 AI 素材')}</legend>
      {refs.map(ref => <div key={ref.id} className="tm-mat">
        <span>{ref.title || itemsById.get(ref.id)?.title || ref.id} · v{ref.version}</span>
        {making && ref.external && <small>这条素材需要你在外部工具里使用</small>}
        {editable ? <>
          <select aria-label={tr('素材用途')} disabled={disabled} value={ref.usage}
            onChange={e => setRefs(refs.map(item => item.id === ref.id ? { ...item, usage: e.target.value } : item))}>
            {(making?(ref.usages??[ref.usage]).map(id=>[id,usageLabels[id]]):Object.entries(uses))
              .map(([id, text]) => <option key={id} value={id}>{tr(text)}</option>)}
          </select>
          <button type="button" className="md-btn is-small" disabled={disabled}
            onClick={() => setRefs(refs.filter(item => item.id !== ref.id))}>{tr('移除')}</button>
        </> : <small>{tr((making?usageLabels[ref.usage]:uses[ref.usage]) || ref.usage)}</small>}
      </div>)}
    </fieldset>}
  </div>
}
