import React from 'react'
import { tr } from './teamLocale.js'
import { useResource, useRetriedWrite } from './teamApi.js'
import { materialCategories } from '../src/material-library.js'
import { productFormats } from '../src/capability-rules.js'
import { periodRange } from './teamDashboardModel.js'
import { number, percent, Pick, Select, StackBars, TrendLines } from './teamDashboardParts.jsx'

const defaults={
  owner:'',period:'today',month:'',from:'',to:'',grouped:false,
  cards:['materialsPublished','usedByOthers','makings','returnRate','ideas','postsRegistered'],
  charts:[1,2,3,4,5],chart:'month'
}
const aliases={published:'postsRegistered',ideaUses:'ideaReused',materials:'materialsPublished',
  materialUses:'usedByOthers',artifacts:'makings'}
const originLabels={original:'自己写',hot:'热点',copy:'复制同事',chat:'宿主对话'}
const formatLabels={...Object.fromEntries(Object.entries(productFormats).map(([id,item])=>[id,item.label])),unknown:'未记录类型'}
const track=(id,label,value=values=>values[id])=>({id,label,value})
const charts=[
  {id:1,name:'新增素材与他人引用',tracks:[track('materialsPublished','新增素材'),track('usedByOthers','被他人引用')],lines:true},
  {id:2,name:'素材评分构成',tracks:[track('up','👍'),track('mid','😐'),track('down','👎')]},
  {id:3,name:'一键制作次数与回传率',tracks:Object.entries(formatLabels).map(([id,label])=>track(id,label,values=>values.formats[id]??0)),
    rate:{...track('returnRate','回传率'),format:percent,color:'#955139'}},
  {id:4,name:'灵感、素材和成品新增数',tracks:[track('ideas','灵感'),track('materials','素材'),track('artifacts','成品')],grouped:true},
  {id:5,name:'素材累计数',tracks:materialCategories.map(([id,label])=>track(id,label))}
]
const chartOptions=charts.map(chart=>[chart.id,chart.name])

function preferences(saved, catalog) {
  const initial=saved && typeof saved==='object'?saved:{}
  const known=new Set(catalog.map(item=>item.id))
  const cards=Array.isArray(initial.cards)?[...new Set(initial.cards.map(id=>aliases[id]||id).filter(id=>known.has(id)))]:defaults.cards
  const chartIds=Array.isArray(initial.charts)?initial.charts.filter(id=>charts.some(chart=>chart.id===id)):defaults.charts
  return {...defaults,...initial,cards,charts:initial.charts?.some?.(id=>typeof id==='string')?defaults.charts:chartIds}
}

function Breakdown({ values, kind }) {
  const labels=kind==='ideas'?originLabels:formatLabels
  if (!values || !Object.keys(values).length) return null
  return <small>{Object.entries(values).map(([id,value])=>tr(labels[id]||id)+' '+number(value)).join(' · ')}</small>
}

const signalText = signal => {
  if (!signal) return '—'
  if ('adoption' in signal) return tr('候选采纳率')+' '+percent(signal.adoption)
  if ('hit' in signal) {
    const {fit,partial,unfit}=signal.recommendations
    const entries=[[fit,'合适'],[partial,'部分合适'],[unfit,'不合适']]
      .map(([value,label])=>tr(label)+' '+percent(value)).join('、')
    return tr('推荐命中率')+' '+percent(signal.hit)+' · '+entries
  }
  if ('issueAdoption' in signal) return tr('议题采纳率')+' '+percent(signal.issueAdoption)
  return tr('回传率')+' '+percent(signal.returnRate)
}

function CardVersions({ rows }) {
  if (!rows?.length) return <p>{tr('本期没有任务卡运行。')}</p>
  return <div className="md-table-wrap tm-scroll"><table className="md-table is-plain">
    <thead><tr>{['任务卡','卡片版本','代码修订号','运行次数','成功率','结果信号']
      .map(title=><th scope="col" key={title}>{tr(title)}</th>)}</tr></thead>
    <tbody>{rows.map(item=><tr key={[item.cardId,item.cardVersion,item.codeRevision].join('/')}>
      <th>{item.cardId}</th><td>{item.cardVersion}</td><td>{item.codeRevision}</td>
      <td>{number(item.runs)}</td><td>{percent(item.successRate)}</td><td>{signalText(item.signal)}</td>
    </tr>)}</tbody>
  </table></div>
}

function Contributors({ base, metric, range, revision }) {
  const [show,setShow]=React.useState(false)
  const result=useResource(show?base+'/metrics/people?'+new URLSearchParams({...range,id:metric.id}):'',revision)
  return <details onToggle={event=>setShow(event.currentTarget.open)}>
    <summary>{tr('查看全员')}</summary>
    {result.error && <p role="alert">{result.error}</p>}
    {result.value?.items.map(person=><div key={person.id} className="tm-tools">
      <strong>{person.name}</strong><span>{number(person.value)}</span>
      <Breakdown values={person.breakdown} kind={metric.id} />
    </div>)}
  </details>
}

function Metrics({ personal, base, range, person, cards, grouped, revision }) {
  const result=useResource(cards.length?base+'/metrics?'+new URLSearchParams({...range,person,ids:cards.join(',')}):'',revision)
  if (result.error) return <p role="alert">{result.error}</p>
  if (!cards.length) return <p>{tr('在定制面板选择要显示的指标。')}</p>
  const items=result.value?.items || []
  const display=metrics=><div className="tm-metrics">
    {metrics.map(metric=><article key={metric.id} className="md-tile tm-metric"
      style={metric.unit==='table'?{gridColumn:'1 / -1'}:undefined}>
      <small>{tr(metric.label)}</small>
      {metric.unit==='table' && !metric.reason ? <CardVersions rows={metric.value} /> :
        <h2>{metric.value?.sampleTooSmall?tr('样本不足'):metric.unit==='ratio'?percent(metric.value):number(metric.value)}</h2>}
      <small>{tr(metric.reason||metric.note)}</small>
      {metric.reason && <small>{tr(metric.note)}</small>}
      <Breakdown values={metric.breakdown} kind={metric.id} />
      {!personal && metric.scope==='A' && <Contributors {...{base,metric,range,revision}} />}
    </article>)}
  </div>
  if (!grouped) return display(items)
  const groups=[...new Set(items.map(metric=>metric.group))]
  return groups.map(group=><section key={group} aria-label={tr(group)}><h3>{tr(group)}</h3>
    {display(items.filter(metric=>metric.group===group))}
  </section>)
}

function TrendChart({ base, chart, chartRange, at, person, revision }) {
  const result=useResource(base+'/metrics/trends?'+new URLSearchParams({chart:chart.id,range:chartRange,at,person}),revision)
  const props={points:result.value?.points || [],label:chart.name,tracks:chart.tracks,rate:chart.rate,grouped:chart.grouped}
  return <figure className="md-tile tm-trend">
    <figcaption><strong>{tr(chart.name)}</strong></figcaption>
    {result.error && <p role="alert">{result.error}</p>}
    {result.value?.reason && <p>{tr(result.value.reason)}</p>}
    {!!props.points.length && (chart.lines ? <TrendLines {...props} /> : <StackBars {...props} />)}
  </figure>
}

export function InsightsBoard({ base, me, people, revision, initial, catalog, external }) {
  const [p,setPrefs]=React.useState(()=>preferences(initial?.owner===me.id?{...initial,owner:'me'}:initial,catalog.items))
  const [saveError,setSaveError]=React.useState('')
  const current=React.useRef(p)
  const queue=React.useRef(Promise.resolve())
  const op=useRetriedWrite()
  function change(part,reset=false) {
    const next={...current.current,...(reset?defaults:part)}
    current.current=next
    setPrefs(next)
    queue.current=queue.current.catch(()=>{}).then(()=>op.send(base+'/preferences','PUT',{data:{dashboard:next}}))
      .then(()=>setSaveError('')).catch(error=>setSaveError(error.message))
  }
  const now=catalog.today
  const range=periodRange(p.period,p.month,p.from,p.to,now)
  const personal=me.membership==='personal'
  const person=personal?me.id:p.owner==='me'?me.id:p.owner
  const choices=[['','全团队'],['me','我'],...people.filter(item=>item.id!==me.id).map(item=>[item.id,item.name||item.id])]
  const displayCharts=p.charts.map(id=>charts.find(chart=>chart.id===id)).filter(Boolean)
  return <section>
    {external({range,person})}
    <section aria-label={tr('内部数据台')}>
      <h2>{tr('内部数据台')}</h2>
      <div className="tm-filters">
        {!personal && <Select name="负责人" value={p.owner} choices={choices} onChange={owner=>change({owner})}/>}
        <Select name="观察周期" value={p.period} choices={[
          ['today','今日'],['month','本月'],['year','本年'],['fixed','指定月份'],['custom','指定日期区间']
        ]} onChange={period=>change({period})}/>
        {p.period==='fixed' && <label>{tr('月份')}<input type="month" value={p.month||now.slice(0,7)} max={now.slice(0,7)}
          onChange={e=>change({month:e.target.value})}/></label>}
        {p.period==='custom' && <><label>{tr('起日')}<input type="date" value={p.from||now} max={p.to||now}
          onChange={e=>change({from:e.target.value})}/></label>
          <label>{tr('止日')}<input type="date" value={p.to||now} min={p.from||undefined} max={now}
            onChange={e=>change({to:e.target.value})}/></label></>}
      </div>
      <details><summary>{tr('定制我的数据台')}</summary>
        <label><input type="checkbox" checked={p.grouped===true} onChange={event=>change({grouped:event.target.checked})} />
          {tr('按类别分组')}</label>
        <Pick name="首页指标" options={catalog.items.map(item=>[item.id,item.label])} chosen={p.cards} set={cards=>change({cards})}/>
        <Pick name="趋势指标" options={chartOptions} chosen={p.charts} set={charts=>change({charts})}/>
        <button className="md-btn" type="button" onClick={()=>change({},true)}>{tr('恢复默认')}</button>
      </details>
      {saveError && <p role="alert">{tr('个人设置保存失败')} · {saveError}
        <button className="md-btn" type="button" onClick={()=>change({})}>{tr('重试保存')}</button></p>}
      <h3>{range.from} {tr('至')} {range.to}</h3>
      <Metrics personal={personal} {...{base,range,person,revision}} cards={p.cards} grouped={p.grouped} />
      <div className="tm-tools"><h3>{tr('趋势')}</h3>
        <Select name="展示周期" value={p.chart} choices={[['month','月度 · 按周'],['year','年度 · 按月']]}
          onChange={chart=>change({chart})} />
      </div>
      {displayCharts.map(chart=><TrendChart key={chart.id} {...{base,chart,person,revision}} at={range.to} chartRange={p.chart} />)}
    </section>
  </section>
}
