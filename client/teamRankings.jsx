import React from 'react'
import { tr } from './teamLocale.js'
import { limits } from '../src/capability-rules.js'
import { materialCategories } from '../src/material-library.js'
import { enc, request, useOperation, useResource } from './teamApi.js'

function RankingGroup({ title, rows, people, openRow, busy, lastUsed }) {
  return <section><h2>{title}</h2>
    {!rows.length && <p>{tr('这个范围暂无素材。')}</p>}
    <ol className="tm-list">{rows.map(row => <li key={row.id}>
      <button type="button" className="md-btn" onClick={() => openRow(row)} disabled={busy}>{row.title}</button>
      <p>{materialCategories.find(([kind]) => kind === row.kind)?.[1]} · {people.find(person => person.id === row.authorId)?.name || row.authorId}
        {row.insufficient ? ' · 评价不足 '+limits.sampleMin+' 份' :
          ' · 👍 ' + row.up + ' · 好评率 ' + (row.share == null ? '—' : new Intl.NumberFormat('zh-CN',{style:'percent',maximumFractionDigits:1}).format(row.share))}
        {' · 使用 ' + row.uses + ' 次 · ' + row.users + ' 人'}</p>
      {lastUsed && <small>最近一次使用：{row.lastUsedAt ? lastUsed.format(new Date(row.lastUsedAt)) : '暂无'}</small>}
      {row.flags.includes('stale') && <small>{tr('待更新')}</small>}
      {row.untested && <small>{tr('待体验')}</small>}
    </li>)}</ol>
  </section>
}

export function MaterialRankings({ base, people, open, revision, team }) {
  const [kind,setKind] = React.useState('all')
  const [window,setWindow] = React.useState('90')
  const ranking = useResource(base + '/materials/rankings?' + new URLSearchParams({kind,window}),revision)
  const op = useOperation()
  const lastUsed=new Intl.DateTimeFormat('zh-CN',{timeZone:team.timezone||'Asia/Shanghai',dateStyle:'medium',timeStyle:'short'})
  const openRow = row => op.run(async () => open({type:'materials',row:await request(base + '/materials/' + enc(row.id))}))
  return <section aria-label={tr('素材 Top')}>
    <div className="tm-filters">
      <label>{tr('分类')}<select value={kind} onChange={e => setKind(e.target.value)}>
        <option value="all">{tr('全部素材')}</option>
        {materialCategories.map(([id,label]) => <option key={id} value={id}>{label}</option>)}
      </select></label>
      <label>{tr('时间范围')}<select value={window} onChange={e => setWindow(e.target.value)}>
        <option value="90">{tr('近 90 天')}</option><option value="all">{tr('全部时间')}</option>
      </select></label>
    </div>
    {(op.error || ranking.error) && <p role="alert">{op.error || ranking.error}</p>}
    {ranking.value && <>
      <RankingGroup title="Top" rows={ranking.value.top} lastUsed={lastUsed} people={people} openRow={openRow} busy={op.busy} />
      <RankingGroup title={tr('新素材体验区')} rows={ranking.value.trials} people={people} openRow={openRow} busy={op.busy} />
    </>}
  </section>
}
