import React from 'react'
import { day, enc, request, useOperation, useResource, write } from './teamApi.js'
import { PostReadings, MonitorStatus, CheckpointCoverage } from './teamPostReadings.jsx'
import { labels, defaults, periodRange, ticks, measure } from './teamDashboardModel.js'

const mediaLabels={text:'纯文字',image:'图片',album:'相册',video:'视频'}
const format=n=>n==null?'—':n.toLocaleString('zh-CN')
const formatChange=n=>n>0?'+'+format(n):format(n)
const time=(value,zone)=>value?new Date(value).toLocaleString('zh-CN',{timeZone:zone}):'尚无读数'
function Select({name,value,onChange,choices}) {
  return <label>{name}<select aria-label={name} value={value} onChange={e=>onChange(e.target.value)}>
    {choices.map(([id,title])=><option key={id} value={id}>{title}</option>)}</select></label>
}
function Pick({name,chosen,set}) {
  return <fieldset><legend>{name}</legend>{Object.entries(labels).map(([key,label])=><label key={key}>
    <input type="checkbox" checked={chosen.includes(key)} onChange={e=>set(e.target.checked?[...chosen,key]:chosen.filter(k=>k!==key))}/>{label}
  </label>)}{chosen.length>1&&<div>显示顺序 {chosen.map((k,i)=><button className="md-btn" key={k} disabled={!i}
    onClick={()=>{const copy=[...chosen];[copy[i-1],copy[i]]=[copy[i],copy[i-1]];set(copy)}} title={'前移'+labels[k]}>{labels[k]} ↑</button>)}</div>}</fieldset>
}
function Spark({metric,days,rows,mode,started,connectDay,platform}) {
  const byDay=new Map(rows.filter(r=>r.metric===metric).map(row=>[row.day,row]))
  const points=days.map(d=>measure(metric,byDay.has(d)?[byDay.get(d)]:[],mode,d,started,platform).value)
  const nums=points.filter(Number.isFinite), low=Math.min(0,...nums), high=Math.max(1,...nums), h=74,w=520
  const y=n=>4+(high-n)/(high-low)*(h-8), x=i=>6+(w-12)*i/Math.max(1,days.length-1)
  let path='', previous=false
  for(let i=0;i<points.length;i++){
    if(points[i]===null){previous=false;continue}
    path+=(previous?' L':' M')+x(i)+' '+y(points[i]);previous=true
  }
  return <figure className="md-tile tm-trend"><figcaption><strong>{labels[metric]}</strong></figcaption>
    {days.length>0?<><svg role="img" aria-label={labels[metric]+'趋势'} viewBox={'0 0 '+w+' '+h} style={{width:'100%',maxHeight:110}}>
      <line x1={0} x2={w} y1={y(0)} y2={y(0)} stroke="currentColor" opacity=".18"/>
      <path className="md-chart-line" pathLength="1" d={path}/>
      {points.map((v,i)=>v!==null&&<circle key={days[i]} cx={x(i)} cy={y(v)} r="2.8" fill="currentColor"><title>{days[i]}　{format(v)}</title></circle>)}
    </svg><small>{days[0]} 至 {days.at(-1)} · {nums.length}/{days.length} 个有值时点</small>
    <details><summary>展开趋势数字</summary><div className="tm-tools">{days.map((d,i)=><span key={d}>
      {connectDay?<button className="md-btn" onClick={()=>connectDay(d)}>{d}</button>:d}　{format(points[i])}</span>)}</div></details></>:<small>尚无已结束的月份</small>}
    </figure>
}
function Posts({base,revision,filters,range,set,people,open,zone,admin}) {
  const [page,setPage]=React.useState(0),[selected,select]=React.useState(''),[pending,purge]=React.useState(''),[updates,updated]=React.useReducer(n=>n+1,0),op=useOperation()
  const [optimistic,setOptimistic]=React.useState(null)
  const available=Object.keys(labels).filter(k=>k.includes('.')&&(!filters.platform||k.startsWith(filters.platform+'.')))
  const metric=available.includes(filters.postMetric)?filters.postMetric:available[0]
  const params=new URLSearchParams({...range,owner:filters.owner,platform:filters.platform,target:filters.target,media:filters.media,
    publishedFrom:filters.publishedFrom,publishedTo:filters.publishedTo,artifactId:filters.artifactId,postId:filters.postId,
    metric,minValue:filters.minValue,mode:filters.mode,readings:"period"})
  const key=params.toString()
  React.useEffect(()=>{setPage(0);select('')},[key])
  const posts=useResource(base+'/dashboard/posts?'+key+'&page='+page,revision+updates,60000)
  React.useEffect(()=>{
    if(!optimistic?.saved || posts.value===optimistic.before) return
    const post=posts.value?.items.find(row=>row.id===optimistic.id)
    if(post && !Object.entries(optimistic.setting).every(([key,value])=>
      (key==='paused'?(!post.monitored||post.status==='paused'):Boolean(post[key]))===value)) return
    setOptimistic(null)
  },[posts.value,optimistic])
  const openVersion=(id,version)=>op.run(async()=>open({type:'artifacts',snapshot:true,
    row:await request(base+'/artifacts/'+enc(id)+'/versions/'+enc(version))}))
  const policy=(id,setting)=>op.run(async()=>{
    const prior=optimistic?.id===id?optimistic:null
    const edit={id,setting:{...prior?.setting,...setting},before:posts.value,saved:false}
    setOptimistic(edit)
    try {
      await write(base+'/dashboard/posts/'+enc(id)+'/monitor-policy','PUT',setting)
      setOptimistic({...edit,saved:true})
      updated()
    } catch(error) {
      setOptimistic(prior)
      throw error
    }
  })
  return <section><h3>逐帖查数</h3><p>{filters.mode==='total'
    ?'按每篇帖子截至所选日期最后查到的总数筛选。'
    :'按每篇帖子在所选日期内实际增加或减少的数量筛选。'}</p>
    <div className="tm-filters">
      <Select name="官方指标" value={metric} choices={available.map(k=>[k,labels[k]])} onChange={v=>set({postMetric:v})}/>
      {[['发帖起日','publishedFrom','date'],['发帖止日','publishedTo','date'],['成品编号','artifactId','text'],
        ['投递号或平台帖号','postId','text'],['指标至少','minValue','number']].map(([name,k,type])=>
        <label key={k}>{name}<input type={type} value={filters[k]} onChange={e=>set({[k]:e.target.value})}/></label>)}
    {Boolean(filters.postId||filters.artifactId)&&<button className="md-btn" onClick={()=>set({postId:'',artifactId:''})}>清除成品与帖子筛选</button>}
    </div>
    {posts.error&&<p role="alert">{posts.error}</p>}{op.error&&<p role="alert">{op.error}</p>}
    <div className="tm-list">{posts.value?.items.map(post=>{
      const p=optimistic?.id===post.id?{...post,...optimistic.setting}:post
      const paused=p.paused ?? (!p.monitored||p.status==='paused')
      return <article key={p.id}>
      <strong>{p.title}</strong><p>{people.find(m=>m.id===p.ownerId)?.name||p.ownerId} · {p.label} · {mediaLabels[p.media]} · {p.day} 发布</p>
      <p>{labels[metric]}　{filters.mode==='total'?format(p.total):formatChange(p.change)} · 最近读取 {time(p.observedAt,zone)}
      {' · '}期间取得 {p.reads}/{p.expected} 次读数 · {p.comparisons} 段可比较区间{p.detail?' · '+p.detail:''}</p>
      <small>平台编号 {(p.receipt?.ids||[]).join('、')} · 投递 {p.id} · 成品 {p.artifactId}
        {p.platform==='telegram'&&p.media==='album'?' · 相册以首条消息读数':''}</small>
      <div><MonitorStatus post={p} zone={zone}/></div>
      {admin&&<div className="tm-tools">
      <label><input type="checkbox" checked={!!p.focus} disabled={op.busy}
        onChange={e=>policy(p.id,{focus:e.target.checked})}/>首日重点观察（加读 6、12 小时）</label>
      <label><input type="checkbox" checked={!!p.evergreen} disabled={op.busy}
        onChange={e=>policy(p.id,{evergreen:e.target.checked})}/>90 天后每 30 天观察</label>
      <button className="md-btn" disabled={op.busy} onClick={()=>policy(p.id,{paused:!paused})}>
        {paused?'恢复监测':'暂停监测'}</button>
      {pending===p.id?<><span>已确认原帖删除或可见性变更？将清除该帖的官方读数及归档。</span>
        <button className="md-btn" disabled={op.busy} onClick={()=>op.run(async()=>{
          await write(base+'/dashboard/posts/'+enc(p.id)+'/monitor','PUT',{active:false,erase:true});purge('');updated()
        })}>确认清除</button><button className="md-btn" onClick={()=>purge('')}>取消</button></>:<button className="md-btn" onClick={()=>purge(p.id)}>清理已下架帖子读数</button>}</div>}
      <div><button className="md-btn" onClick={()=>set({artifactId:p.artifactId,postId:''})}>筛选这个成品</button>
        <button className="md-btn" onClick={()=>set({postId:p.id})}>只看这条投递</button>
        <button className="md-btn" onClick={()=>select(selected===p.id?'':p.id)}>查看原始读数</button>
        <button className="md-btn" onClick={()=>openVersion(p.artifactId,p.version)}>成品 v{p.version}</button></div>
      {selected===p.id&&<PostReadings {...{base,people,...range}} deliveryId={p.id} revision={revision+updates} openArtifact={openVersion}/>}
    </article>})}</div>
    {posts.value?.items.length===0&&<p>此筛选下没有帖子。</p>}
    <div className="tm-tools"><button className="md-btn" disabled={!page} onClick={()=>setPage(page-1)}>上一页</button>
      <span>第 {page+1} 页</span><button className="md-btn" disabled={(posts.value?.items?.[0]?.matches||0)<=(page+1)*50} onClick={()=>setPage(page+1)}>下一页</button></div>
    </section>
}
function Budget({base,revision}) {
  const [updates,updated]=React.useReducer(n=>n+1,0),[amount,edit]=React.useState(null),op=useOperation()
  const {value,error}=useResource(base+'/dashboard/monitor-budget',revision+updates,60000)
  const current=amount ?? (value?.configured ? String(value.monthlyUsd) : '')
  return <details><summary>X 读取月预算</summary>
    {error&&<p role="alert">{error}</p>}
    {value&&<><p>{value.configured?'本月预算 $'+value.monthlyUsd:'待管理员设置预算'} · 已预留 ${value.usedUsd} · 可用 ${value.remainingUsd}</p>
      <p>按每帖每次读取 ${value.unitUsd} 保守预留，剩余额度预计还可读取 {Math.floor((value.remainingUsd+0.0000001)/value.unitUsd).toLocaleString()} 帖次。
        额度用完后暂停 X 读取，实际费用以 X 账单为准。</p>
      <form className="tm-tools" onSubmit={e=>{e.preventDefault();op.run(async()=>{
        await write(base+'/dashboard/monitor-budget','PUT',{monthlyUsd:Number(current)});updated();edit(null)
      })}}>
        <label>团队月预算（美元）<input type="number" min="0" max="1000000" step="0.01" required value={current} onChange={e=>edit(e.target.value)}/></label>
        <button className="md-btn" disabled={op.busy}>保存月预算</button>
      </form></>}
    {op.error&&<p role="alert">{op.error}</p>}
  </details>
}
export function LegacyDashboard(props) {
  const pref=useResource(props.base+'/preferences',0)
  if(pref.error)return <p role="alert">{pref.error}</p>
  if(!pref.value)return <p>正在读取数据台…</p>
  return <Board key={props.base+props.me.id} {...props} initial={pref.value.data?.dashboard}/>
}
function Board({base,revision,team,me,people,open,openDay,initial}) {
  const [p,prefs]=React.useState(()=>({...defaults,...initial})),[saveError,error]=React.useState('')
  const queue=React.useRef(Promise.resolve()),now=day(Date.now(),team.timezone),zone=team.timezone||'Asia/Shanghai'
  function change(part,replace=false) {
    const next=replace?{...defaults}:{...p,...part}
    prefs(next)
    queue.current=queue.current.catch(()=>{}).then(()=>write(base+'/preferences','PUT',{data:{dashboard:next}}))
      .then(()=>error('')).catch(e=>error(e.message))
  }
  const range=periodRange(p.period,p.month,p.from,p.to,now)
  const chartRange=periodRange(p.chart==='year'?'chartYear':'chartMonth',p.period==='fixed'?p.month:range.to.slice(0,7),'','',now)
  const unit=p.chart==='year'?'month':'day'
  const days=ticks(chartRange,unit,now,p.progressing)
  const common={owner:p.owner,platform:p.platform,target:p.target,media:p.media}
  const query=(r,unit,readings)=>base+'/dashboard?'+new URLSearchParams({...r,...common,unit,readings})
  const summary=useResource(query(range,'day','period'),revision,60000)
  const trend=useResource(query(chartRange,unit,'trend'),revision,60000)
  const targets=useResource(base+'/dashboard/targets',revision)
  const capacity=useResource(team.role==='admin'?base+'/dashboard/capacity':'',revision,300000)
  const cards=(p.cards||[]).filter(k=>labels[k]),charts=(p.charts||[]).filter(k=>labels[k])
  return <section><div className="tm-filters">
    <Select name="负责人" value={p.owner} choices={[['','全团队'],['me','我'],...people.map(v=>[v.id,v.name||v.id])]} onChange={owner=>change({owner})}/>
    <Select name="平台" value={p.platform} choices={[['','全平台'],['x','X'],['telegram','Telegram']]} onChange={platform=>change({platform,target:''})}/>
    <Select name="账号或频道" value={p.target} choices={[['','全部目标'],...(targets.value?.items||[]).filter(i=>!p.platform||i.platform===p.platform)
      .map(i=>[i.target,i.label+' · '+i.target])]} onChange={target=>change({target})}/>
    <Select name="内容类型" value={p.media} choices={[['','全部'],...Object.entries(mediaLabels)]} onChange={media=>change({media})}/>
    <Select name="观察周期" value={p.period} choices={[['today','今日'],['month','本月'],['year','本年'],['fixed','指定月份'],['custom','指定日期区间']]}
      onChange={period=>change({period})}/>
    {p.period==='fixed'&&<label>月份<input type="month" value={p.month||now.slice(0,7)} onChange={e=>change({month:e.target.value})}/></label>}
    {p.period==='custom'&&[['from','起日'],['to','止日']].map(([key,title])=><label key={key}>{title}<input type="date"
      value={p[key]||now} onChange={e=>change({[key]:e.target.value})}/></label>)}
    <Select name="平台数据怎么看" value={p.mode} choices={[['change','看这段时间的变化'],['total','看截至当天的总数']]} onChange={mode=>change({mode})}/>
    </div>
    <p>{p.mode==='total'
      ?'截至 '+range.to+'，每篇帖子用最后一次查到的数字相加。最后读取的日期可能更早。'
      :'从 '+range.from+' 到 '+range.to+'，比较每篇帖子第一次和最后一次查到的数字，再把各篇的变化相加。'}</p>
    {(p.platform || p.target || p.media) && <small>平台、目标和内容类型筛选用于发帖与平台读数。灵感、素材、草稿和成品按负责人及观察日期统计。</small>}
    <details><summary>定制我的数据台</summary><Pick name="首页指标" chosen={cards} set={cards=>change({cards})}/>
      <Pick name="趋势指标" chosen={charts} set={charts=>change({charts})}/><button className="md-btn" onClick={()=>change({},true)}>恢复默认</button></details>
    {saveError&&<p role="alert">个人设置保存失败：{saveError} <button className="md-btn" onClick={()=>change({})}>重试保存</button></p>}
    {summary.error&&<p role="alert">{summary.error}</p>}{trend.error&&<p role="alert">{trend.error}</p>}
    {team.role==='admin'&&<Budget base={base} revision={revision}/>}
    <h3>{range.from} 至 {range.to}</h3>
    {summary.value&&<><div className="tm-metrics">
      {cards.map(k=>{const m=measure(k,summary.value.items,p.mode,range.to,summary.value.startedDay,p.platform)
        return <article className="md-tile tm-metric" key={k}><small>{labels[k]}</small><h2>{p.mode==='change'&&k.includes('.')?formatChange(m.value):format(m.value)}</h2>
          <small>{m.note}</small>{m.at&&<small>最近读取 {time(m.at,zone)}</small>}</article>})}
    </div>{cards.includes('ideas')&&summary.value.origins?.length>0&&<small>灵感来源　{summary.value.origins.map(o=>
      (({original:'原创',hot:'热点',copy:'同事副本',web:'网页',wecom:'企微',migration:'导入'})[o.origin]||o.origin)+' '+o.count).join(' · ')}</small>}
    <small>采用与草稿统计从 {time(summary.value.startedAt,zone)} 开始。{summary.value.pending?'汇总正在更新。':''}
      {summary.value.archived&&<>　{summary.value.onlineFrom} 之前的明细已归档。跨归档日期的变化只计入仍能读取的明细。</>}</small></>}
    {summary.value?.coverage&&<details><summary>查看观察节点覆盖</summary><CheckpointCoverage rows={summary.value.coverage}/></details>}
    <div className="tm-tools"><h3>趋势</h3><Select name="展示周期" value={p.chart} choices={[['month','月度 · 按日'],['year','年度 · 按月']]} onChange={chart=>change({chart})}/>
    {unit==='month'&&<label><input type="checkbox" checked={p.progressing} onChange={e=>change({progressing:e.target.checked})}/>含进行中的月份</label>}</div>
    {charts.some(k=>k.includes('.'))&&<small>平台趋势按每{unit==='day'?'天':'月'}实际取得的读数计算，缺少读数的时段留空。</small>}
    {trend.value&&charts.map(k=><Spark key={k} metric={k} rows={trend.value.items} mode={p.mode} days={days} started={trend.value.startedDay}
      platform={p.platform} connectDay={unit==='day' ? date => openDay({
        date,owner:p.owner==='me'?me.id:p.owner,platform:p.platform,target:p.target,media:p.media
      }) : null}/>)}
    <Posts {...{base,revision,people,range,open,zone}} admin={team.role==='admin'} filters={p} set={change}/>
    {team.role==='admin'&&<details><summary>容量与保存</summary>{capacity.error&&<p role="alert">{capacity.error}</p>}
      {capacity.value&&<p>监测 {capacity.value.monitored.toLocaleString()} 帖 · 数据库 {(capacity.value.databaseBytes/1048576).toFixed(1)} MiB ·
      数据卷 {capacity.value.volumeRatio==null?'未挂载监控':Math.round(capacity.value.volumeRatio*100)+'% 已用'}。{capacity.value.review?'已达容量复核线。':''}</p>}
      <p>按 20 名成员、每天 20 次投递规划，起步使用 4 核、16 GiB 内存和 200 GiB 可扩容 SSD。1.5 万条监测帖或数据卷使用 70% 时复核。附件和备份另计。</p>
      <p>官方逐帖明细按月归档，近 24 个月在线。日、月、年汇总在线 5 年。原创内容和已采用版本长期保留。</p></details>}
    </section>
}
