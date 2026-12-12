import React from 'react'
import { Dialog } from './ui.jsx'
import { enc, request, useResource, useRetriedWrite } from './teamApi.js'

const statusNames = {open:'开放中',direction:'已转为团队方向',met:'已满足'}

export function Demands({base,me,team,revision,refresh,open,initialId}) {
  const [body,setBody] = React.useState('')
  const [status,setStatus] = React.useState('')
  const [form,setForm] = React.useState(null)
  const [value,setValue] = React.useState('')
  const data = useResource(base + '/demands?status=' + status,revision)
  const materials = useResource(form?.action === 'met' ? base + '/materials?library=1' : null,revision)
  const op = useRetriedWrite()

  React.useEffect(() => {
    if (initialId && data.value) document.getElementById('demand-' + initialId)?.scrollIntoView({block:'nearest'})
  }, [initialId,data.value])

  function start(action,row) {
    setValue(action === 'direction' ? row.body.slice(0,150) : action === 'vote' ?
      row.votes.find(vote => vote.userId === me.id)?.note ?? '' : '')
    op.clear()
    setForm({action,row})
  }

  async function sendForm() {
    const {action,row} = form
    const settings = {
      vote:['vote',{note:value}],
      direction:['to-direction',{version:row.version,label:value}],
      met:['met',{version:row.version,materialId:value}]
    }
    const [path,payload] = settings[action]
    await op.send(base + '/demands/' + enc(row.id) + '/' + path,'POST',payload)
    setForm(null)
    refresh()
  }

  return <section aria-label="需求池">
    <form className="tm-tools" onSubmit={e => { e.preventDefault(); op.run(async () => {
      await op.send(base + '/demands','POST',{body})
      setBody('')
      setStatus('open')
      refresh()
    }) }}>
      <label className="md-field">提出需求<input value={body} onChange={e => setBody(e.target.value)} maxLength={500} required /></label>
      <button className="md-btn is-primary" type="submit" disabled={!body.trim() || op.busy}>提交需求</button>
    </form>
    <div className="tm-filters"><label>状态<select value={status} onChange={e => setStatus(e.target.value)}>
      <option value="">全部状态</option>
      {Object.entries(statusNames).map(([id,name]) => <option key={id} value={id}>{name}</option>)}
    </select></label></div>
    {(data.error || (!form && op.error)) && <p role="alert">{data.error || op.error}</p>}
    {!data.value && !data.error && <p role="status">正在读取…</p>}
    {data.value?.items.length === 0 && <p>还没有符合条件的需求。</p>}
    <div className="tm-list">
      {data.value?.items.map(row => <article className="md-tile" key={row.id} id={'demand-' + row.id}>
        <h3>{row.body}</h3>
        <p>{statusNames[row.status]} · {row.authorName || '复盘提出'} · +1 {row.voteCount} 人 · 复盘提到 {row.reviewMentions} 次</p>
        {row.votes.length > 0 && <ul>{row.votes.map(vote => <li key={vote.userId}>
          {vote.name}{vote.note && ' · ' + vote.note}</li>)}</ul>}
        {row.direction && <p>团队方向 · {row.direction.title}</p>}
        {row.material && <button type="button" className="md-btn is-small" disabled={op.busy}
          onClick={() => op.run(async () => open({type:'materials',row:await request(base + '/materials/' + enc(row.material.id))}))}>
          已发布素材 · {row.material.title}</button>}
        <div className="tm-tools">
          <button type="button" className="md-btn is-small" disabled={op.busy} onClick={() => start('vote',row)}>
            {row.ownVote ? '补充说明' : '+1'}</button>
          {row.ownVote && <button type="button" className="md-btn is-small" disabled={op.busy} onClick={() => op.run(async () => {
            await op.send(base + '/demands/' + enc(row.id) + '/vote','DELETE')
            refresh()
          })}>取消 +1</button>}
          {row.status === 'open' && team.role === 'admin' && <button type="button" className="md-btn is-small"
            disabled={op.busy} onClick={() => start('direction',row)}>转为团队方向</button>}
          {row.status !== 'met' && (team.role === 'admin' || row.authorId === me.id) &&
            <button type="button" className="md-btn is-small" disabled={op.busy} onClick={() => start('met',row)}>标为已满足</button>}
        </div>
      </article>)}
    </div>
    {form && <Dialog title={{vote:'补充说明',direction:'转为团队方向',met:'标为已满足'}[form.action]} onClose={() => setForm(null)}>
      <form onSubmit={e => { e.preventDefault(); op.run(sendForm) }}>
        {form.action === 'met' ? <label className="md-field">已发布素材
          <select value={value} onChange={e => setValue(e.target.value)} required>
            <option value="">请选择素材</option>
            {materials.value?.items.filter(row => row.state === 'published').map(row =>
              <option key={row.id} value={row.id}>{row.title}</option>)}
          </select>
        </label> : <label className="md-field">{form.action === 'vote' ? '补充说明（选填）' : '方向名称'}
          <input maxLength={form.action === 'vote' ? 500 : 150} value={value} onChange={e => setValue(e.target.value)} />
        </label>}
        {(op.error || materials.error) && <p role="alert">{op.error || materials.error}</p>}
        <button className="md-btn is-primary" type="submit" disabled={op.busy || (form.action !== 'vote' && !value.trim())}>确认</button>
      </form>
    </Dialog>}
  </section>
}
