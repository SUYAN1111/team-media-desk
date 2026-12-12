import React from 'react'
import { day, enc, request, safeUrl, useOperation, useResource } from './teamApi.js'
import { tr } from './teamLocale.js'

function Avatar({ item }) {
  const [failed, setFailed] = React.useState(false)
  return <span className="tm-cal-avatar" title={item.authorName} aria-label={item.authorName}>
    {item.avatarUrl && !failed
      ? <img src={item.avatarUrl} alt="" referrerPolicy="no-referrer" onError={() => setFailed(true)} />
      : Array.from(item.authorName)[0]}
  </span>
}

export function PublishedCalendar({ base, people, team, revision, open, jumpToDay, manage, initial = {} }) {
  const zone = team.timezone || 'Asia/Shanghai'
  const today = day(Date.now(), zone)
  const [month, setMonth] = React.useState((initial.date || today).slice(0, 7))
  const [selected, choose] = React.useState(initial.date || today)
  const [owner, setOwner] = React.useState(initial.owner || '')
  const [platform, setPlatform] = React.useState(initial.platform || '')
  const [target, setTarget] = React.useState(initial.target || '')
  const [media, setMedia] = React.useState(initial.media || '')
  const targets = useResource(base + '/dashboard/targets', revision)
  const query = new URLSearchParams({ month, authorId: owner, platform })
  const calendar = useResource(month ? base + '/calendar?' + query : '', revision, 30000)
  const op = useOperation()
  const grouped = new Map()
  for (const item of calendar.value?.items || []) {
    const kind = !item.media.length ? 'text' : item.media.length > 1 ? 'album' :
      item.media[0].type.startsWith('video/') ? 'video' : 'image'
    if ((target && item.targetId !== target) || (media && kind !== media)) continue
    if (!grouped.has(item.day)) grouped.set(item.day, [])
    grouped.get(item.day).push(item)
  }
  const start = new Date(month + '-01T00:00:00Z')
  const padding = (start.getUTCDay() + 6) % 7
  const count = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth()+1, 0)).getUTCDate()
  const weeks = Math.ceil((padding + count) / 7) || 5
  return <section className="md-board-page tm-calendar-page" aria-label={tr('日历')}>
    <div className="md-schedule tm-calendar-layout">
    <section className="md-tile md-cal-tile">
    <header className="md-cal-head">
      <span className="md-cal-num">{month.slice(-2)}</span>
      <div className="md-cal-month"><span>{month.slice(0,4)}</span><em>{tr('日历')}</em></div>
    </header>
    <div className="tm-filters">
      <label>{tr('月份')}<input type="month" value={month} onChange={e => {
        setMonth(e.target.value); choose(e.target.value ? e.target.value + '-01' : '')
      }} /></label>
      <label>{tr('负责人')}<select value={owner} onChange={e => setOwner(e.target.value)}>
        <option value="">{tr('全团队')}</option>{people.map(p => <option key={p.id} value={p.id}>{p.name || p.id}</option>)}
      </select></label>
      <label>{tr('平台')}<select value={platform} onChange={e => { setPlatform(e.target.value); setTarget('') }}>
        <option value="">{tr('全部平台')}</option>{(calendar.value?.platforms || [{id:'x',name:'X'},{id:'telegram',name:'Telegram'}])
          .map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
      </select></label>
      <label>账号或频道<select value={target} onChange={e => setTarget(e.target.value)}>
        <option value="">全部目标</option>{(targets.value?.items || []).filter(t => !platform || t.platform === platform)
          .map(t => <option key={t.platform+t.target} value={t.target}>{t.label} · {t.target}</option>)}
      </select></label>
      <label>内容类型<select value={media} onChange={e => setMedia(e.target.value)}>
        <option value="">全部</option><option value="text">纯文字</option><option value="image">图片</option>
        <option value="album">相册</option><option value="video">视频</option>
      </select></label>
      <button className="md-btn" onClick={manage}>{tr('帖子')}</button>
    </div>
    {calendar.error && <p role="alert">{calendar.error}</p>}
    {op.error && <p role="alert">{op.error}</p>}
    <div className="md-cal-weeks">{['一','二','三','四','五','六','日'].map(s => <span key={s}>周{s}</span>)}</div>
    <div className="md-cal-grid tm-days tm-published-days" style={{'--rows':weeks}}>
      {Array.from({ length:padding }, (_,i) => <span className="md-cal-cell is-outside" key={'pad'+i} />)}
      {Array.from({ length:count }, (_,i) => {
        const date = month + '-' + String(i+1).padStart(2,'0')
        const members = new Map((grouped.get(date) || []).map(r => [r.authorId,r]))
        return <button className={'md-cal-cell'+(date===today?' is-today':'')} key={date} aria-label={date + ' ' + [...members.values()].map(r=>r.authorName).join('、')}
          aria-pressed={selected === date} onClick={() => choose(date)}>
          <span className="md-cal-date">{i+1}</span><span className="tm-cal-avatars">{[...members.values()].map(r => <Avatar key={r.authorId + (r.avatarUrl || '')} item={r} />)}</span>
        </button>
      })}
    </div>
    </section>
    <aside className="md-tile tm-calendar-events">
    {selected && <div className="tm-tools"><h3>{selected}</h3><button className="md-pill is-small" onClick={() => jumpToDay(selected,owner)}>{tr('看当天全部灵感')}</button></div>}
    {!calendar.value && !calendar.error && <p>{tr('正在读取…')}</p>}
    {calendar.value && !(grouped.get(selected)?.length) && <p>{tr('当天没有已确认发布的帖子。')}</p>}
    <div className="tm-list">{(grouped.get(selected) || []).map(row => <article key={row.key}>
      <strong>{[row.authorName, row.platformName, row.label || row.targetId].filter(Boolean).join(' · ')}</strong>
      <small>{row.unknownTime ? '实际发布时间未知' : row.actualAt ?
        new Date(row.actualAt).toLocaleTimeString('zh-CN', { timeZone:zone }) : row.day}{row.targetId && ' · ' + row.targetId}</small>
      <p style={{whiteSpace:'pre-wrap'}}>{row.text}</p>
      {row.media.map(f => <div key={f.id}>{f.type.startsWith('image/')
        ? <img className="tm-cal-media" src={base+'/files/'+enc(f.id)} alt={f.name} loading="lazy" />
        : f.type.startsWith('video/') ? <video className="tm-cal-media" src={base+'/files/'+enc(f.id)} controls preload="metadata" />
        : <a href={base+'/files/'+enc(f.id)}>{f.name}</a>}</div>)}
      <footer>{safeUrl(row.url) && <a target="_blank" rel="noopener noreferrer" href={safeUrl(row.url)}>{tr('查看原帖')}</a>}
        <button className="md-btn" disabled={!row.contentBound || op.busy} onClick={() => op.run(async () => {
          const frozen = await request(base+'/artifacts/'+enc(row.artifactId)+'/versions/'+enc(row.artifactVersion))
          open({type:'artifacts',row:frozen,snapshot:true})
        })}>{tr('查看成品 v')}{row.artifactVersion}</button>
      </footer>
    </article>)}</div>
    </aside></div>
  </section>
}
