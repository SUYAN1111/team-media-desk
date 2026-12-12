import React from 'react'
import { tr } from './teamLocale.js'
import { reasonTags, limits } from '../src/capability-rules.js'
import { enc, useResource, useRetriedWrite } from './teamApi.js'
import { Dialog, IconButton } from './ui.jsx'

const choices = [['up','👍'],['mid','😐'],['down','👎']]
const recommendationOptions = [['fit','合适'],['partial','部分合适'],['unfit','不合适']]

function EvaluationForm({ endpoint, value, close, reload }) {
  const { evaluation, materials, entry } = value
  const [items, setItems] = React.useState(() => Object.fromEntries(
    (evaluation?.items || []).filter(item => materials.some(material =>
      material.id === item.materialId && material.version === item.materialVersion)).map(item => [item.materialId,item])))
  const [recommendation, setRecommendation] = React.useState(evaluation?.recommendation || '')
  const [body, setBody] = React.useState(evaluation?.body || '')
  const [restricted, setRestricted] = React.useState(evaluation?.restricted && materials.length > 0)
  const [targets, setTargets] = React.useState((evaluation?.targetMaterialIds || []).filter(id => materials.some(row => row.id === id)))
  const op = useRetriedWrite()
  const complete = materials.every(ref => items[ref.id]?.rating) && (entry !== 'ai' || recommendation) &&
    (!restricted || targets.length > 0)
  function update(ref, data) {
    setItems(previous => ({...previous, [ref.id]:{
      materialId:ref.id, materialVersion:ref.version, reasons:[], ...previous[ref.id], ...data
    }}))
  }
  return <Dialog title={evaluation ? tr('修改我的评价') : tr('填写评价')} className="tm-sheet"
    onClose={() => { if (!op.busy) close() }}>
    <div className="tm-fields">
      {materials.map(ref => <fieldset key={ref.id}>
        <legend>{ref.title || tr('本次使用的素材')} · v{ref.version}</legend>
        <div className="tm-tools">{choices.map(([id,label]) => <label key={id}>
          <input type="radio" name={'rating-' + ref.id} value={id} checked={items[ref.id]?.rating === id} disabled={op.busy}
            onChange={() => update(ref,{rating:id,...(id === 'up' && {reasons:[]})})} />{label}
        </label>)}</div>
        {!!items[ref.id]?.rating && items[ref.id].rating !== 'up' && <div className="tm-tools">
          {reasonTags.map(reason => <label key={reason}><input type="checkbox" disabled={op.busy}
            checked={items[ref.id].reasons.includes(reason)} onChange={event => {
              const reasons = items[ref.id].reasons
              update(ref,{reasons:event.target.checked ? [...reasons,reason] : reasons.filter(item => item !== reason)})
            }} />{reason}</label>)}
        </div>}
      </fieldset>)}
      {entry === 'ai' && <label>{tr('推荐合适吗')}<select disabled={op.busy} value={recommendation}
        onChange={e => setRecommendation(e.target.value)}>
        <option value="">{tr('请选择')}</option>
        {recommendationOptions.map(([id,label]) => <option key={id} value={id}>{label}</option>)}
      </select></label>}
      <label>{tr('署名文字（选填）')}<textarea value={body} maxLength={6000} rows={3} readOnly={op.busy}
        onChange={e => setBody(e.target.value)} /></label>
      {materials.length > 0 && <label><input type="checkbox" checked={!!restricted} disabled={op.busy}
        onChange={e => setRestricted(e.target.checked)} />{tr('仅作者和管理员可见')}</label>}
      {restricted && <fieldset><legend>{tr('选择文字给谁看')}</legend>
        <p>{tr('只有你、管理员和所选素材的作者能看到')}</p>
        {materials.map(ref => <label key={ref.id}><input type="checkbox" checked={targets.includes(ref.id)} disabled={op.busy}
          onChange={e => setTargets(e.target.checked ? [...targets,ref.id] : targets.filter(id => id !== ref.id))} />
          {ref.title || ref.id}</label>)}
      </fieldset>}
      {op.error && <p role="alert">{op.error}</p>}
      <div className="md-form-foot">
        <button type="button" className="md-btn" disabled={op.busy} onClick={close}>{tr('稍后填写')}</button>
        <button type="button" className="md-btn is-primary" disabled={op.busy || !complete} onClick={() => op.run(async () => {
          await op.send(endpoint,'PUT',{...(evaluation && {version:evaluation.version}),
            items:materials.map(ref => items[ref.id]), recommendation:entry === 'ai' ? recommendation : null,
            body, restricted:!!restricted, targetMaterialIds:restricted ? targets : []})
          reload()
          close()
        })}>{tr('保存评价')}</button>
      </div>
    </div>
  </Dialog>
}

export function EvaluationControl({ base, row, revision, due, refresh }) {
  const endpoint = base + '/artifacts/' + enc(row.id) + '/evaluation'
  const [shown, setShown] = React.useState(!!due)
  const state = useResource(endpoint, revision)
  const close = () => setShown(false)
  return <>
    <button type="button" className="md-btn" onClick={() => setShown(true)}>
      {state.value?.evaluation ? tr('修改我的评价') : tr('填写评价')}
    </button>
    {shown && (state.value ? <EvaluationForm endpoint={endpoint} value={state.value} close={close} reload={refresh} /> :
      <Dialog title={tr('填写评价')} onClose={close}>
        {state.error ? <p role="alert">{state.error}</p> : <p>{tr('正在读取评价…')}</p>}
      </Dialog>)}
  </>
}

export function EvaluationCounts({ counts }) {
  if (!counts) return null
  if (counts.insufficient) return <p>评价不足 {limits.sampleMin} 份</p>
  return <>
    <p>{choices.map(([id,emoji]) => <React.Fragment key={id}>{emoji} {counts[id]}　</React.Fragment>)}</p>
    {Object.keys(counts.reasons).length > 0 && <p>{Object.entries(counts.reasons)
      .map(([reason, count]) => reason + ' ' + count).join(' · ')}</p>}
  </>
}

export function ArtifactLikes({ base, row, me, revision }) {
  const endpoint = base + '/artifacts/' + enc(row.id)
  const [tick, reload] = React.useReducer(n => n + 1, 0)
  const result = useResource(endpoint, revision + '/' + tick)
  const likers = result.value?.likers || row.likers || []
  const liked = likers.some(person => person.id === me.id)
  const op = useRetriedWrite()
  return <div className="tm-tools">
    {row.authorId !== me.id && <IconButton icon="heart" label={liked ? tr('取消点赞') : tr('点赞')}
      aria-pressed={liked} active={liked} disabled={op.busy || !result.value}
      onClick={() => op.run(async () => {
        await op.send(endpoint + '/like', liked ? 'DELETE' : 'POST', undefined)
        reload()
      })} />}
    {likers.length > 0 && <small>点赞 {likers.length} · {likers.map(person => person.name).join('、')}</small>}
    {(op.error || result.error) && <p role="alert">{op.error || result.error}</p>}
  </div>
}
