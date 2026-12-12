import React from 'react'
import { enc, request, useLongOperation, useResource, useRetriedWrite } from './teamApi.js'
import { Dialog, Segmented } from './ui.jsx'
import { PostsPage } from './teamPosts.jsx'

const tabs = [{ value:'team', label:'团队复盘' }, { value:'posts', label:'帖子表现' }]
const levels = {day:'日',week:'周',month:'月',year:'年'}
const states = {running:'生成中',done:'已生成',failed:'未生成',empty:'没有新评价',open:'待处理',adopted:'已采纳',
  rejected:'已驳回',verified:'已检验',pending:'待审批',approved:'已批准',applied:'已生效',reverted:'已撤销',
  recorded:'仅记录','candidate-ready':'候选版本待激活'}
const kinds = {evaluation:'评价',feedback:'素材心得',comment:'评论'}
const proposals = {ranking:'素材排行',direction:'团队方向',recommend:'推荐偏好','task-card':'AI 任务卡',
  'dev-suggestion':'研发建议',retain:'保留',revert:'撤销',keep:'保持现状'}
const actions = {'remind-author':'提醒处理','flag-broken':'请作者确认是否失效','record-missing':'记录缺少的素材'}
const metrics = {changedRatings:'评分修改',recommendationsRated:'推荐评价',evaluationText:'制作评价文字',
  feedback:'心得',comments:'评论',likes:'点赞'}

export function ReviewSourceDialog({ base, source, revision, close, open }) {
  const result = useResource(base + '/review-sources/' + enc(source.kind) + '/' + enc(source.id) + (source.pointId?'?pointId='+enc(source.pointId):''), revision)
  const op = useRetriedWrite()
  async function openParent() {
    const parent = result.value.parent
    const type = parent.kind === 'material' ? 'materials' : 'artifacts'
    const row = await request(base + '/' + type + '/' + enc(parent.id))
    close()
    open({type,row})
  }
  return <Dialog className="tm-sheet" title={'原话来源 · ' + kinds[source.kind]} onClose={close} width={580}>
    {(result.error || op.error) && <p role="alert">{result.error || op.error}</p>}
    {!result.value && !result.error && <p role="status">正在读取…</p>}
    {result.value && <>
      <p>{result.value.author} · {new Date(result.value.writtenAt).toLocaleString('zh-CN')}
        {result.value.restricted && ' · 受限文字'}</p>
      <blockquote className="tm-prewrap">{result.value.body}</blockquote>
      <button type="button" className="md-btn" onClick={() => op.run(openParent)} disabled={op.busy}>
        {result.value.parent.title}
      </button>
    </>}
  </Dialog>
}

function Quote({quote,show}) {
  return <blockquote className="tm-prewrap">
    {quote.text}
    {quote.source && <div><button className="md-btn is-small" type="button" onClick={() => show(quote.source)}>
      查看原{ kinds[quote.source.kind] || '话' }</button></div>}
  </blockquote>
}

function ReviewStats({stats,label='统计数字'}) {
  const total = stats.ratings
  return <details>
    <summary>{label}</summary>
    <p>素材评分 {total.total} 条 · 👍 {total.up} · 😐 {total.mid} · 👎 {total.down}</p>
    <div className="tm-tools">{Object.entries(metrics).map(([key,label]) =>
      <span key={key}>{label} {stats[key] ?? 0}</span>)}</div>
    {Object.keys(total.reasons).length > 0 && <p>{Object.entries(total.reasons).map(([reason,count]) => reason + ' ' + count).join(' · ')}</p>}
    {stats.byMaterial.length > 0 && <ul>{stats.byMaterial.map(row => <li key={row.materialId}>
      {row.title} · {row.insufficient ? '评价不足 3 份' : '👍 ' + row.up + ' · 😐 ' + row.mid + ' · 👎 ' + row.down}
    </li>)}</ul>}
    {Object.keys(stats.byFormat).length > 0 && <p>{Object.entries(stats.byFormat).map(([format,data]) =>
      ({copy:'文案',post:'图文',slides:'演示文稿',video:'视频'}[format] || '未记录类型') + ' ' + data.total + ' 条').join(' · ')}</p>}
    {stats.proposalChecks?.length > 0 && <ul>{stats.proposalChecks.map(item =>
      <li key={item.id}>{proposals[item.kind]} · 检验指标 {item.metric} · 生效前 {printValue(item.before)} · 生效后 {printValue(item.after)}</li>)}</ul>}
  </details>
}

function Issue({issue,show,decide,locked}) {
  return <article className="md-tile" id={'review-issue-' + issue.id}>
    <h4>{issue.title}</h4>
    <p>{states[issue.status]} · {actions[issue.action]} · {issue.people} 人
      {issue.restricted && ' · 受限文字'}{issue.reason && ' · ' + issue.reason}</p>
    {issue.quotes.map(quote => <Quote key={quote.id} quote={quote} show={show} />)}
    {issue.canDecide && <div className="tm-tools">
      {issue.status === 'open' && <>
        <button className="md-btn" type="button" disabled={locked} onClick={() => decide(issue,'adopted')}>采纳</button>
        <button className="md-btn" type="button" disabled={locked} onClick={() => decide(issue,'rejected')}>驳回</button>
      </>}
      {issue.status === 'adopted' && <button className="md-btn" type="button" disabled={locked}
        onClick={() => decide(issue,'verified')}>标为已检验</button>}
    </div>}
  </article>
}

function printValue(value) {
  if (value == null) return '—'
  if (typeof value === 'object') {
    if (value.sampleTooSmall) return '样本不足'
    if (Array.isArray(value)) return value.length + ' 条'
    return Object.values(value).map(printValue).join(' · ')
  }
  return String(value)
}

function Proposal({proposal,admin,show,decide,locked,navigate}) {
  const beforeAfter = proposal.beforeAfter
  return <article className="md-tile" id={'review-proposal-' + proposal.id}>
    <h4>{proposals[proposal.kind]} · {states[proposal.status]}</h4>
    <p className="tm-prewrap">{proposal.problem}</p>
    {proposal.mentions > 0 && <p>{proposal.people} 人 · {proposal.mentions} 份独立来源</p>}
    {proposal.quotes.map((quote,index) => <Quote key={quote.id + ':' + index} quote={quote} show={show} />)}
    {beforeAfter.before != null && <p>变更前 · {printValue(beforeAfter.before)}</p>}
    {beforeAfter.after != null && <p>变更后 · {printValue(beforeAfter.after)}</p>}
    {beforeAfter.instructions && <p className="tm-prewrap">AI 指令 · {beforeAfter.instructions}</p>}
    {beforeAfter.prohibitions && <p className="tm-prewrap">禁止事项 · {printValue(beforeAfter.prohibitions)}</p>}
    <p>预期 · {proposal.expected}</p>
    {proposal.checkMetric && <p>检验指标 · {proposal.checkMetric}</p>}
    {proposal.reason && <p>{proposal.reason}</p>}
    {admin && <div className="tm-tools">
      {(proposal.status === 'pending' || proposal.status === 'failed') && <button type="button" className="md-btn"
        disabled={locked} onClick={() => decide(proposal,'approve')}>{proposal.status === 'failed' ? '重新批准' : '批准'}</button>}
      {proposal.status === 'pending' && <button type="button" className="md-btn" disabled={locked}
        onClick={() => decide(proposal,'reject')}>驳回提案</button>}
      {proposal.status === 'candidate-ready' && <button type="button" className="md-btn"
        onClick={() => navigate('settings',{cardId:proposal.target.cardId})}>查看候选版本</button>}
    </div>}
  </article>
}

function TeamReviews({base,team,revision,refresh,open,tell,navigate,selection}) {
  const [selected,setSelected] = React.useState(selection?.reviewId || null)
  const [source,setSource] = React.useState(null)
  const [reject,setReject] = React.useState(null)
  const [reason,setReason] = React.useState('')
  const [level,setLevel] = React.useState('')
  const [range,setRange] = React.useState({from:'',to:''})
  const op = useRetriedWrite()
  const run = useLongOperation()
  const filters = Object.fromEntries(Object.entries({...range,level}).filter(([,value]) => value))
  const archive = useResource(base + '/reviews?' + new URLSearchParams(filters), revision, 12000)
  const numbers = useResource(base + '/reviews/stats?' + new URLSearchParams(
    Object.entries(range).filter(([,value]) => value)), revision)
  const detail = useResource(selected && base + '/reviews/' + enc(selected), revision)
  const results = useResource(base + '/my-feedback-results', revision)
  const adopted = useResource(selection?.level === 'week' || detail.value?.level === 'week' ? base + '/issues?status=adopted' : null, revision)
  const admin = team.role === 'admin'
  const locked = op.busy || run.busy
  React.useEffect(() => { if (selection?.reviewId) setSelected(selection.reviewId) }, [selection])
  React.useEffect(() => {
    if (detail.value && selection?.reviewId === detail.value.id && selection.id) {
      const row = document.getElementById('review-' + selection.type + '-' + selection.id)
      row?.scrollIntoView({block:'nearest'})
    }
  }, [selection, detail.value?.id])
  React.useEffect(() => {
    if (selection?.type === 'review-due' && archive.value) {
      const button = document.getElementById('generate-review-' + selection.level)
      button?.scrollIntoView({block:'nearest'})
      button?.focus({preventScroll:true})
    }
  }, [selection,archive.value?.due.length])

  function chooseRun(path,payload={}) {
    return op.run(async () => {
      try {
        const result = await run.run(base + path,payload)
        if (result) {
          setSelected(result.id)
          tell(result.status === 'empty' ? '今天没有新评价' : '复盘已生成')
        }
      } finally { refresh() }
    })
  }
  function nextStep(record,decision,proposal=false,reason='') {
    return op.run(async () => {
      const endpoint = base + (proposal ? '/proposals/' : '/issues/') + enc(record.id) + '/decide'
      try {
        if (proposal && record.kind === 'task-card' && decision === 'approve')
          await run.run(endpoint,{version:record.version,decision,reason})
        else
          await op.send(endpoint,'POST',{version:record.version,[proposal ? 'decision' : 'status']:decision,reason})
        setReject(null)
      } finally { refresh() }
    })
  }
  function chooseDecision(record,decision,proposal=false) {
    if (['rejected','reject'].includes(decision)) {
      setReason('')
      setReject({record,decision,proposal})
    } else nextStep(record,decision,proposal)
  }
  const report = detail.value
  return <>
    <div className="tm-tools">
      <button className="md-btn is-primary" type="button" disabled={locked || !archive.value}
        onClick={() => chooseRun('/reviews/day')}>生成今日复盘</button>
      {archive.value && <span>今日剩余 {archive.value.remaining} 次</span>}
      {run.busy && <><span role="status">正在生成…</span>
        <button type="button" className="md-btn" onClick={() => run.cancel().catch(error => tell(error.message))}>取消生成</button></>}
    </div>
    {(archive.error || op.error || run.problem) && <p role="alert">{archive.error || op.error || run.problem}</p>}
    {archive.value?.due.length > 0 && <section>
      <h2>到期复盘</h2>
      <div className="tm-tools">{archive.value.due.map(row => <button className="md-btn" type="button" id={'generate-review-' + row.level}
        disabled={locked || row.running} key={row.level} onClick={() => chooseRun('/reviews/' + row.level + '/' + enc(row.periodKey))}>
        生成{levels[row.level]}复盘 · {row.from} 至 {row.to}</button>)}</div>
    </section>}
    <section>
      <h2>复盘存档</h2>
      <div className="tm-filters">
        <label>级别<select value={level} onChange={e => setLevel(e.target.value)}>
          <option value="">全部级别</option>
          {Object.entries(levels).map(([id,label]) => <option key={id} value={id}>{label}复盘</option>)}
        </select></label>
        <label>起始日<input type="date" value={range.from} max={range.to || undefined}
          onChange={e => setRange({...range,from:e.target.value})} /></label>
        <label>结束日<input type="date" value={range.to} min={range.from || undefined}
          onChange={e => setRange({...range,to:e.target.value})} /></label>
      </div>
      {numbers.error && <p role="alert">{numbers.error}</p>}
      {numbers.value && <ReviewStats stats={numbers.value.stats}
        label={'统计数字 · ' + numbers.value.from + ' 至 ' + numbers.value.to} />}
      {archive.value?.items.length === 0 && <p>当前范围内还没有复盘。</p>}
      {Object.entries(levels).map(([name,label])=>{
        const rows = archive.value?.items.filter(row => row.level === name) ?? []
        return rows.length > 0 && <section key={name}>
          <h3>{label}复盘</h3>
          <div className="tm-tools">{rows.map(row =>
            <button className="md-btn is-small" key={row.id} type="button" aria-pressed={row.id === selected}
              onClick={() => setSelected(row.id)}>
              {row.periodKey} · 第 {row.seq} 次 · {states[row.status]}
            </button>)}</div>
        </section>
      })}
      {detail.error && <p role="alert">{detail.error}</p>}
      {report && <article className="md-tile">
        <h3>{levels[report.level]}复盘 · {report.periodKey} · 第 {report.seq} 次</h3>
        <p>{states[report.status]}{report.problem && ' · ' + report.problem}</p>
        {report.summary && <p className="tm-prewrap">{report.summary}</p>}
        {report.digest && <p className="md-muted tm-prewrap">摘要 · {report.digest}</p>}
        <ReviewStats stats={report.stats} />
        {report.status === 'failed' && <button type="button" className="md-btn" disabled={locked}
          onClick={() => report.level === 'day' ? chooseRun('/reviews/day') :
            chooseRun('/reviews/' + report.level + '/' + enc(report.periodKey),{regenerate:report.seq > 1})}>重试复盘</button>}
        {admin && report.level !== 'day' && report.seq === 1 && report.status === 'done' && <button type="button"
          className="md-btn" disabled={locked || archive.value?.items.some(row => row.level === report.level &&
            row.periodKey === report.periodKey && row.seq === 2 && row.status !== 'failed')}
          onClick={() => chooseRun('/reviews/' + report.level + '/' + enc(report.periodKey),{regenerate:true})}>重新生成</button>}
        <h3>议题</h3>
        {report.issues.length === 0 && <p>当前没有可查看的议题。</p>}
        {report.issues.map(issue => <Issue key={issue.id} issue={issue} show={setSource} locked={locked} decide={chooseDecision} />)}
        {report.stats.verify?.length > 0 && <section>
          <h3>已采纳，待检验</h3>
          {report.stats.verify.map(item => {
            const issue = adopted.value?.items.find(row => row.id === item.id)
            return issue ? <Issue key={item.id} issue={issue} show={setSource} locked={locked} decide={chooseDecision} />
              : <p key={item.id}>{item.title}</p>
          })}
        </section>}
        {report.proposals.length > 0 && <section><h3>提案</h3>{report.proposals.map(proposal =>
          <Proposal key={proposal.id} proposal={proposal} admin={admin} show={setSource} locked={locked} navigate={navigate}
            decide={(record,decision) => chooseDecision(record,decision,true)} />)}</section>}
      </article>}
    </section>
    <section>
      <h2>我的意见处理结果</h2>
      {results.error && <p role="alert">{results.error}</p>}
      {results.value?.items.length === 0 && <p>还没有意见处理结果。</p>}
      {results.value?.items.map(item => <article className="md-tile" key={item.id}>
        <p>{item.issue ? states[item.issue.status] + ' · ' + item.issue.title : '已整理'}</p>
        {item.issue?.reason && <p>{item.issue.reason}</p>}
        <Quote quote={item} show={setSource} />
      </article>)}
    </section>
    {reject && <Dialog title={reject.proposal ? '驳回提案' : '驳回议题'} onClose={() => setReject(null)}>
      <form onSubmit={e => {e.preventDefault(); nextStep(reject.record,reject.decision,reject.proposal,reason)}}>
        <label className="md-field">驳回理由<textarea required maxLength={2000} value={reason} onChange={e=>setReason(e.target.value)} /></label>
        {op.error && <p role="alert">{op.error}</p>}
        <button className="md-btn is-primary" type="submit" disabled={locked || !reason.trim()}>确认驳回</button>
      </form>
    </Dialog>}
    {source && <ReviewSourceDialog base={base} source={source} revision={revision} close={() => setSource(null)} open={open} />}
  </>
}

export function ReviewsPage({ selection, ...args }) {
  const [tab,setTab] = React.useState(selection?.type === 'post' ? 'posts' : 'team')
  React.useEffect(() => { if (selection?.type) setTab(selection.type === 'post' ? 'posts' : 'team') }, [selection])
  return <section>
    <Segmented label="复盘视图" options={args.me.membership==='personal'?[{value:'team',label:'个人复盘'},tabs[1]]:tabs} value={tab} onChange={setTab} />
    {tab === 'team' ? <TeamReviews {...args} selection={selection} /> :
      <PostsPage {...args} review initialPostId={selection?.type === 'post' ? selection.id : null} />}
  </section>
}
