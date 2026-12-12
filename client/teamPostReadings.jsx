import React from 'react'
import { tr } from './teamLocale.js'
import { labels } from './teamDashboardModel.js'
import { enc, useResource } from './teamApi.js'
import { Dialog } from './ui.jsx'

const states = {planned:'等待下次观察', collecting:'正在读取', paused:'已暂停', archived:'常规观察已结束',
  budget:'X 读取预算暂停', rate_limited:'平台限流，等待重试', permission:'等待恢复读取权限', error:'读取失败，等待重试'}
const sourceNames = {x:'X 官方', telegram:'Telegram 官方', manual:'手工补录', csv:'CSV 导入', 'x.analytics.hourly':'X 小时统计'}
const instant = (value, zone) => new Date(value).toLocaleString('zh-CN', {timeZone:zone,hour12:false})
const pointName = h => h == null ? '—' : h < 24 ? h+' 小时' : h/24+' 天'

export function CheckpointCoverage({rows=[]}) {
  if(!rows.length) return <p>所选期间没有已记录的到期观察节点。</p>
  return <div className="md-table-wrap tm-scroll"><table className="md-table is-plain">
    <caption>按计划时间统计，每帖在一个节点取得任一官方指标即计为已读。</caption>
    <thead><tr>{['平台','发布后','记录节点','已读','待执行','全部字段未取得'].map(s=><th key={s}>{s}</th>)}</tr></thead>
    <tbody>{rows.map(r=><tr key={r.platform+r.hours}><td>{r.platform==='x'?'X':'Telegram'}</td><td>{pointName(r.hours)}</td>
      <td>{r.expected}</td><td>{r.known}</td><td>{r.waiting}</td><td>{r.expected-r.known-r.waiting}</td></tr>)}</tbody>
  </table></div>
}

export function MonitorStatus({post,zone}) {
  const status=post.monitored===false?'paused':post.status
  return <small>{states[status] || '等待安排观察'}
    {post.nextAt && !['paused','archived'].includes(status) && <> · 计划观察 {pointName(post.milestoneHours)}（{instant(post.nextAt,zone)}）</>}
    {post.retryAt && ['rate_limited','budget','error'].includes(status) && <> · 可重试时间 {instant(post.retryAt,zone)}</>}
    {post.lastError && <> · {post.lastError}</>}
  </small>
}

export function PostReadings({base,deliveryId,from,to,revision,people=[],openArtifact}) {
  const query=new URLSearchParams({readings:'all'})
  if(from) query.set('from',from)
  if(to) query.set('to',to)
  const detail=useResource(deliveryId?base+'/dashboard/posts/'+enc(deliveryId)+'?'+query:'',revision,60000)
  if(detail.error) return <p role="alert">{detail.error}</p>
  if(!detail.value) return <p>正在读取帖子详情…</p>
  const {post,items,history}=detail.value
  return <section className="tm-post-readings" aria-label="帖子与实际读数">
    <h4>{post.title} · {post.label}</h4>
    <p>实际发布 {instant(post.publishedAt,post.zone)} · {post.zone}</p>
    <MonitorStatus post={post} zone={post.zone}/>
    <details><summary>发布时的文案和附件</summary><p style={{whiteSpace:'pre-wrap'}}>{post.body}</p>
      {post.files.map(f=>f.type.startsWith('image/')?<img className="tm-cal-media" key={f.id} src={base+'/files/'+enc(f.id)} loading="lazy" alt={f.name}/>:
        f.type.startsWith('video/')?<video className="tm-cal-media" key={f.id} src={base+'/files/'+enc(f.id)} preload="metadata" controls aria-label={f.name}/>:
          <a key={f.id} href={base+'/files/'+enc(f.id)}>{f.name}</a>)}
      {openArtifact&&<button className="md-btn" onClick={()=>openArtifact(post.artifactId,post.version)}>查看发送时的成品 v{post.version}</button>}
    </details>
    <Trend observations={items} history={history}/>
    {!items.length && <p>所选期间没有在线观察记录。下一次读取后会显示实际数字。</p>}
    {items.length>0 && <div className="md-table-wrap tm-scroll"><table className="md-table is-plain"><thead><tr>
      {['观察日','指标','累计读数','实际读取时间','计划节点','观察区间与净变化','完整自然日增量','来源','采集连接配置人','状态'].map(k=><th key={k}>{k}</th>)}
    </tr></thead><tbody>{[...items].reverse().map(r=><tr key={[r.metric,r.source,r.boundary].join('|')}>
      <td>{r.day}</td><td>{labels[post.platform+'.'+r.metric]||r.metric}</td><td>{r.value?.toLocaleString('zh-CN')??'—'}</td>
      <td>{instant(r.observedAt,post.zone)}</td><td>{pointName(r.milestoneHours)}</td>
      <td>{r.intervalChange!=null ? <>{instant(r.previousObservedAt,post.zone)} → {instant(r.observedAt,post.zone)} · {r.intervalChange>0?'+':''}{r.intervalChange}</> : r.value!=null?'首个有效读数':'—'}</td>
      <td>{r.deltaDay ? r.deltaDay+' · '+r.delta : '—'}</td><td>{sourceNames[r.source]||r.source}</td>
      <td>{people.find(m=>m.id===r.collectorConfiguredBy)?.name || r.collectorConfiguredBy || '未记录'}</td>
      <td>{r.detail || (r.value==null?'未取得':'已取得')}</td>
    </tr>)}</tbody></table></div>}
    {history.length>0&&<details><summary>平台历史日增</summary><table className="md-table"><tbody>{history.map(r=>
      <tr key={[r.day,r.metric,r.source].join('|')}><td>{r.day}</td><td>{r.metric}</td><td>{r.value}</td><td>{sourceNames[r.source]||r.source}</td><td>{instant(r.fetchedAt,post.zone)}</td></tr>)}</tbody></table></details>}
  </section>
}

function Trend({ observations, history }) {
  const [choice,choose]=React.useState('')
  const series = new Map()
  function add(metric, source, label, date, instant, value) {
    const name = [metric, sourceNames[source]||source, tr(label)].join(' · ')
    const points = series.get(name) || []
    const number = value == null ? null : Number(value)
    if (date && Number.isFinite(instant)) {
      points.push({ date, instant, value: Number.isFinite(number) ? number : null })
    }
    series.set(name, points)
  }
  for (const o of observations) {
    add(o.metric, o.source, '累计', o.day, Date.parse(o.observedAt), o.value)
    // Only an aligned interval supplies a natural day's increase.
    if(o.deltaDay) add(o.metric, o.source, '完整自然日增量', o.deltaDay, Date.parse(o.deltaDay), o.delta)
  }
  for (const o of history) {
    add(o.metric, o.source, '平台历史日增', o.day, Date.parse(o.day), o.value)
  }
  const names=[...series.keys()]
  if(!names.length) return null
  const selected=series.has(choice)?choice:names.find(n=>/^(impression_count|views) · (X 官方|Telegram 官方) ·/.test(n))||names[0]
  const title=name=>{const [field,...parts]=name.split(' · ')
    return [labels['x.'+field]||labels['telegram.'+field]||field,...parts].join(' · ')}
  return <div><label>观察曲线<select aria-label="观察曲线" value={selected} onChange={e=>choose(e.target.value)}>
    {names.map(n=><option key={n} value={n}>{title(n)}</option>)}</select></label>
    <MetricCurve name={selected} caption={title(selected)} points={series.get(selected).sort((a,b)=>a.instant-b.instant)}/>
  </div>
}

function MetricCurve({ name, caption, points }) {
  const known = points.filter((p) => p.value !== null)
  if (!known.length)
    return (
      <figure className="tm-tile">
        <figcaption>{caption}</figcaption>
        <small>{tr('暂无可核实的读数')}</small>
      </figure>
    )
  const min = Math.min(...known.map((p) => p.value), 0)
  const max = Math.max(...known.map((p) => p.value), 0)
  const width = Math.max(1, points.at(-1).instant - points[0].instant)
  const x = (p) => 6 + (276 * (p.instant - points[0].instant)) / width
  const y = (p) => 70 - (64 * (p.value - min)) / Math.max(1, max - min)
  let path = '',
    previous = null
  for (const p of points) {
    if (p.value === null) {
      previous = null
      continue
    }
    const nextDayOrSame = previous && Date.parse(p.date) - Date.parse(previous.date) <= 86400000
    path += (nextDayOrSame ? 'L' : 'M') + x(p) + ' ' + y(p) + ' '
    previous = p
  }
  return (
    <figure className="tm-tile">
      <figcaption>{caption}</figcaption>
      <svg role="img" aria-label={name} viewBox="0 0 288 76">
        <path d={path} fill="none" stroke="currentColor" strokeWidth="2" />
        {known.map((p, i) => (
          <circle key={i} cx={x(p)} cy={y(p)} r="2.5" fill="currentColor">
            <title>
              {p.date} · {p.value}
            </title>
          </circle>
        ))}
      </svg>
      <small>
        {known[0].date}　{known[0].value} → {known.at(-1).date}　{known.at(-1).value}
      </small>
      <details>
        <summary>{tr('查看每个数据点')}</summary>
        <table className="md-table is-plain">
          <tbody>
            {points.map((p, i) => (
              <tr key={i}>
                <td>{p.date}</td>
                <td>{p.value ?? tr('未取得')}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </details>
    </figure>
  )
}


export const readingValue = point => point?.value == null ? '—' :
  (point.approximate ? '约 ' : '') + point.value.toLocaleString('zh-CN')
export const readingTime = (value, zone) => value ?
  new Date(value).toLocaleString('zh-CN', { timeZone: zone }) : '—'

function ReadingPoints({ points, label }) {
  if (!points.length) return null
  const start = Math.min(...points.map(point => Date.parse(point.observedAt)))
  const span = Math.max(...points.map(point => Date.parse(point.observedAt))) - start || 1
  const top = Math.max(...points.map(point => point.value), 1)
  return <svg role="img" aria-label={label + '读数趋势'} viewBox="0 0 320 80" width="320" style={{maxWidth:'100%'}}>
    {points.map(point => <circle key={point.observedAt} fill="currentColor" r="4"
      cx={12 + 296 * (Date.parse(point.observedAt) - start) / span} cy={68 - 56 * point.value / top}>
      <title>{point.observedOn} · {readingValue(point)}</title>
    </circle>)}
  </svg>
}

export function PostReadingHistory({ base, post, revision, zone, close }) {
  const history = useResource(base + '/posts/' + enc(post.id) + '/readings', revision)
  const batches = history.value?.batches
  const name = metric => post.latest.find(item => item.metric === metric)?.label || metric
  const points = batches?.flatMap(batch => batch.readings) || []
  const metrics = [...new Set(points.map(point => point.metric))]
  return <Dialog title={tr('读数历史')} className="tm-sheet" onClose={close}>
    <p>{post.title} · {post.platformName}</p>
    {history.error && <p role="alert">{history.error}</p>}
    {batches?.length === 0 && <p>{tr('还没有读数。')}</p>}
    {metrics.map(metric => <div key={metric}><strong>{name(metric)}</strong>
      <ReadingPoints label={name(metric)} points={points.filter(point => point.metric === metric)} />
    </div>)}
    <div className="tm-list">{batches?.map(batch => <article key={batch.id}>
      <strong>{readingTime(batch.observedAt, zone)}</strong>
      {batch.readings.map(point => <p key={point.metric}>{name(point.metric)} · {readingValue(point)}</p>)}
    </article>)}</div>
  </Dialog>
}
