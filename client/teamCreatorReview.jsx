import React from 'react'
import { day, enc, useOperation, useResource, write } from './teamApi.js'

const mediaNames = { text: '文字', image: '单图', album: '多附件', video: '视频' }

function ReviewCard({ row, base, onOpen, onRead, open, zone }) {
  const [generated, setGenerated] = React.useState(null)
  const [notice, setNotice] = React.useState('')
  const [editing, setEditing] = React.useState(false)
  const [draft, setDraft] = React.useState(row.analysis?.experiment || '')
  const op = useOperation()
  const current = generated && generated.modelKey === row.modelKey ? generated.analysis : row.analysis
  const context = { from: row.from, to: row.to, evidenceKey: row.evidenceKey }
  const endpoint = base + '/creator-review/' + enc(row.id)
  const title = row.title || '未命名成品'
  const readAt = row.observedAt && new Date(row.observedAt).toLocaleString('zh-CN', { timeZone: zone })
  const captureKey = React.useRef(null)
  function store() {
    op.run(async () => {
      captureKey.current ??= crypto.randomUUID()
      try {
        const idea = await write(base + '/posts/' + enc('delivery:' + row.id) + '/to-idea', 'POST', {}, captureKey.current)
        captureKey.current = null
        open({ type: 'ideas', row: idea })
      } catch (error) {
        if (error.status >= 400 && error.status < 500) captureKey.current = null
        throw error
      }
    })
  }
  return <article className="md-tile tm-review-card">
    <small>{row.platform === 'x' ? 'X' : 'Telegram'} · {row.label} · {mediaNames[row.media]} · {day(row.publishedAt, zone)}</small>
    <h3>{title}</h3>
    {row.facts.filter(f => f.id !== 'E1').map(f => <p key={f.id}><small>{f.id}</small> {f.text}</p>)}
    {readAt && <small>读于 {readAt} · 发布后 {Math.round((Date.parse(row.observedAt) - Date.parse(row.publishedAt)) / 3600000)} 小时</small>}
    {row.median === null && <p>{row.value == null ? '还没有可用的读数。' :
      '有 ' + row.sample + ' 篇可比帖，满 5 篇才判断是否超过平时。'}</p>}
    <details>
      <summary>查看发布文案与附件 · v{row.version}</summary>
      <small>E1 · 实际发布的内容</small>
      <p className="tm-prewrap">{row.body || '本次发布没有文字。'}</p>
      {row.attachments.map(file => <div key={file.id} className="tm-tools">
        <a href={base + '/files/' + enc(file.id)} target="_blank" rel="noreferrer">
          {file.type.startsWith('image/') ? <img className="tm-cal-media" loading="lazy"
            src={base + '/files/' + enc(file.id)} alt={file.name} /> : file.name}
        </a>
      </div>)}
      <button className="md-btn" onClick={() => onOpen(row.artifactId, row.version)}>查看发布版成品</button>
    </details>
    <div className="tm-tools">
      <button className="md-btn" onClick={() => onRead(row.id)}>核对这篇的读数</button>
      <button className="md-btn" disabled={op.busy} onClick={store}>先存为灵感</button>
      {row.platform === 'x' && !current && row.body && <button className="md-btn" disabled={op.busy}
        onClick={() => op.run(async () => {
          const res = await write(endpoint + '/analyze','POST',context)
          if (res.analysis) {
            setGenerated({modelKey:row.modelKey, analysis:res.analysis})
            setDraft(previous => previous || res.analysis.experiment)
          }
          setNotice(res.notice || '')
        })}>{op.busy ? '正在分析…' : '用我的 AI 找改进点'}</button>}
      <button className="md-btn" onClick={() => {
        if (!editing && current) setDraft(previous => previous || current.experiment)
        setEditing(!editing)
      }}>{editing ? '收起做法' : '记录下次做法'}</button>
    </div>
    {row.platform === 'telegram' && <small>Telegram 仅在本地比较，可以手动记录下一次想试的做法。</small>}
    {current && <div className="tm-review-experiment">
      <strong>下一篇可以试试</strong>
      {row.median == null && <small>目前缺少历史对照，这里只讨论文案写法。</small>}
      <blockquote>{current.quote}</blockquote>
      {current.question && <p>待验证的问题 · {current.question}</p>}
      <p>{current.experiment}</p>
      <small>我的 AI 选取的原文与实验 · 依据 {current.refs.join('、')}</small>
    </div>}
    {editing && <div className="tm-fields">
      <label>下次创作想采用的做法<textarea maxLength={2000} rows={3} value={draft}
        onChange={e => setDraft(e.target.value)} placeholder="写下具体做法，可以先作为一次实验。" /></label>
      <div className="tm-tools">
        <button className="md-btn" disabled={op.busy || !draft.trim()} onClick={() => op.run(async () => {
          await write(endpoint + '/rule','POST',{ ...context, rule: draft })
          setNotice('已启用到我的写作规则。下次生成工作稿会带上这条做法，可在写作规则里停用。')
        })}>启用到我的写作规则</button>
      </div>
    </div>}
    {notice && <p role="status">{notice}</p>}
    {op.error && <p role="alert">{op.error}</p>}
  </article>
}

export function CreatorReview({ base, revision, filters, openArtifact, open, select, zone }) {
  const params = new URLSearchParams(Object.entries(filters).filter(([,v]) => v))
  const state = useResource(base + '/creator-review?' + params, revision, 60000)
  return <section aria-label="创作复盘">
    <h2>本期值得回看的作品</h2>
    <details><summary>这几篇怎么选的</summary>
      <p>默认看最近七天发布的作品，最多选三篇。优先看超过平时的，其次看有对照的，再看最近发布的。每件成品只选一次。</p>
      <p>优先看官方曝光或浏览，缺少时采用其他可核对的指标。找发布前九十天内同平台、同账号、同媒体类型的其他作品，每帖取最接近的一次读数。指标、来源和官方观察节点须相同，实际帖龄相差最多四分之一，最长两天。满五篇才计算中位数。</p>
      <p>X 作品可点击「用我的 AI 找改进点」，首次分析使用本人宿主模型额度。同一模型与证据会复用已有分析。Telegram 作品在这里直接看数据和文案，自己记录做法。</p>
    </details>
    {state.error && <p role="alert">{state.error}</p>}
    {!state.error && !state.value && <p>正在核对本期作品…</p>}
    {state.value?.items.length === 0 && <p>这个期间没有可复盘的已发布作品，可以调整上方日期。</p>}
    <div className="tm-list">{state.value?.items.map(row =>
      <ReviewCard key={row.evidenceKey} row={row} base={base} onOpen={openArtifact}
        onRead={select} open={open} zone={zone} />)}</div>
  </section>
}
