import React from 'react'
import { makingFormats } from '../src/making-formats.js'
import { enc, request, useOperation, useResource } from './teamApi.js'
import { tr } from './teamLocale.js'
import { Empty } from './ui.jsx'

export function Creation({ base, team, revision, open }) {
  const resource = useResource(base + '/makings/mine', revision, 5000)
  const op = useOperation()
  const time = new Intl.DateTimeFormat('zh-CN', {
    timeZone: team.timezone || team.timeZone || 'Asia/Shanghai', dateStyle:'short', timeStyle:'short'
  })
  function resume(item) {
    return op.run(async () => {
      if (item.stage === 'editing' && item.draftId) {
        const row = await request(base + '/drafts/' + enc(item.draftId))
        open({ type:'drafts', row, making:item })
      } else {
        const row = await request(base + '/artifacts/' + enc(item.id))
        open({ type:'makings', row })
      }
    })
  }
  return <section className="tm-library">
    <div className="tm-tools">
      <button type="button" className="md-btn is-primary" onClick={()=>open({type:'makings',entry:'ai'})}>{tr('AI 帮我做')}</button>
      <button type="button" className="md-btn" onClick={()=>open({type:'makings',entry:'blank'})}>{tr('空白开始')}</button>
    </div>
    <h2>{tr('我进行中的创作')}</h2>
    {(resource.error || op.error) && <p role="alert">{resource.error || op.error}</p>}
    {!resource.value && !resource.error && <p role="status">{tr('正在读取…')}</p>}
    {resource.value?.items.length === 0 && <Empty title={tr('还没有进行中的创作')}/>}
    <div className="tm-grid">
      {resource.value?.items.map(item => <button key={item.id} type="button" className="tm-tile" disabled={op.busy}
        onClick={()=>resume(item)}>
        <small>{tr(makingFormats[item.format]?.label ?? item.format)}</small>
        <strong>{item.title}</strong>
        <span>{tr(item.progress)}</span>
        <small>{time.format(new Date(item.updatedAt))}</small>
      </button>)}
    </div>
  </section>
}
