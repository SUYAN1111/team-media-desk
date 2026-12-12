import { tr } from './teamLocale.js'
import React from 'react'
import { CreatorReview } from './teamCreatorReview.jsx'
import { CheckpointCoverage, PostReadings } from './teamPostReadings.jsx'
import { day, enc, useOperation, useResource, write } from './teamApi.js'

function periodKey(date, unit) {
  if (unit === 'year') return date.slice(0, 4)
  if (unit === 'month') return date.slice(0, 7)
  if (unit === 'quarter') return date.slice(0, 4) + ' Q' + Math.ceil(Number(date.slice(5, 7)) / 3)
  if (unit === 'week') {
    const d = new Date(date + 'T00:00:00Z')
    d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7))
    return d.toISOString().slice(0, 10) + ' 起'
  }
  return date
}

export function Report({ base, filters, value, openArtifact, open, revision, people }) {
  const [unit, setUnit] = React.useState('day'),
    [active, select] = React.useState('')
  const op = useOperation()
  const [summarized, showSummary] = React.useState(null)
  const key = JSON.stringify([filters, unit, active])
  const summary = summarized?.key === key ? summarized.result : null
  const detail = React.useRef(null)
  React.useEffect(() => { select('') }, [base, filters.from, filters.to, filters.platform, filters.authorId])
  React.useEffect(() => { if (active) detail.current?.scrollIntoView({ block: 'start' }) }, [active])
  if (!value) return <p>{tr('正在读取复盘…')}</p>
  const periods = new Map()
  for (const item of value.items) {
    const key = periodKey(item.day, unit)
    const bucket = periods.get(key) || { day: key, published: 0, missing: 0, intervals: 0, changes: {} }
    for (const column of ['published', 'missing', 'intervals'])
      bucket[column] += Number(item[column] || 0)
    for (const [measure, n] of Object.entries(item.changes || {}))
      bucket.changes[measure] = (bucket.changes[measure] ?? 0) + n
    periods.set(key, bucket)
  }
  const deliveries = value.deliveries || [],
    confirmed = deliveries.filter((d) => d.status === 'sent' && (!active || d.id === active))
  return (
    <>
      <CreatorReview base={base} revision={revision} filters={filters} zone={value.timeZone}
        openArtifact={openArtifact} open={open} select={select} />
      {active && <section ref={detail} className="tm-tile">
        <div className="tm-tools"><h3>单篇读数</h3><button className="md-btn" onClick={() => select('')}>收起单篇读数</button></div>
        <PostReadings base={base} deliveryId={active} from={filters.from} to={filters.to}
          revision={revision} people={people} openArtifact={openArtifact} />
      </section>}
      <h2>{active ? '所选投递的报告' : '团队发布报告'}</h2>
      <section className="md-tile md-i-hero tm-report-summary">
        <div className="md-hero-copy">
          <h2 className="md-i-line">
            {tr('确认发布 ')}<b>{confirmed.length}</b> 次 · 涉及 <b>{new Set(confirmed.map(d => d.artifactId)).size}</b> 件成品
          </h2>
          <div className="md-hero-actions">
            {[[false, '生成本期报告'], [true, 'AI 整理本期报告']].map(([useAi, label]) => (
              <button className={'md-pill' + (useAi ? '' : ' is-primary')} key={label} disabled={op.busy}
                onClick={() => op.run(async () => {
                  const path = base + '/metrics/summary'
                  const query = { ...filters, period: unit, deliveryId: active || undefined }
                  try {
                    showSummary({ key, result: await write(path, 'POST', { ...query, useAi }) })
                  } catch (error) {
                    if (!useAi || !error.code?.startsWith('MODEL_') || error.code === 'MODEL_CANCELLED') throw error
                    const result = await write(path, 'POST', { ...query, useAi: false })
                    showSummary({ key, result: { ...result, notice: error.message + '。本次展示程序计算结果。' } })
                  }
                })}>{tr(label)}</button>
            ))}
          </div>
        </div>
        <div className="tm-tools">
        <label>
          {tr('报告周期')}
          <select value={unit} onChange={(e) => setUnit(e.target.value)}>
            {[
              ['day', '日报'],
              ['week', '周报'],
              ['month', '月报'],
              ['quarter', '季报'],
              ['year', '年报']
            ].map(([k, v]) => (
              <option key={k} value={k}>
                {tr(v)}
              </option>
            ))}
          </select>
        </label>
        </div>
      </section>
      {summary && (
        <div className="tm-list">
          {summary.notice && <p>{summary.notice}</p>}
          {summary.facts?.map((fact, i) => (
            <article key={i}>
              <p>{fact.text}</p>
              <footer>
                {(fact.versions || fact.artifactIds?.map(id => ({id})) || []).map(({id,version}) => (
                  <button className="md-btn" key={id+'-'+version} onClick={() => openArtifact(id,version)}>
                    {tr('查看成品 ')}
                    {id.slice(0, 6)}{version ? ' · v'+version : ''}
                  </button>
                ))}
              </footer>
            </article>
          ))}
        </div>
      )}
      {value.funnel && (
        <p>
          {tr('原始灵感 ')}
          {value.funnel.ideas}　已采用 {value.funnel.used}　产生成品 {value.funnel.completed}　已发布{' '}
          {value.funnel.published}
        </p>
      )}
      <small>
        {tr('统计截止 ')}
        {new Date(value.cutoff).toLocaleString('zh-CN', { timeZone: value.timeZone })} · {value.timeZone}
      </small>
      <details><summary>分期统计与采集覆盖</summary>
      <CheckpointCoverage rows={value.coverage} />
      <div className="md-table-wrap tm-scroll">
        <table className="md-table is-plain">
          <thead>
            <tr>
              <th>{tr('期间')}</th>
              <th>{tr('已发')}</th>
              <th>{tr('分平台已知日增')}</th>
              <th>{tr('跨日未分摊')}</th>
              <th>{tr('缺数')}</th>
            </tr>
          </thead>
          <tbody>
            {[...periods.values()].map((e) => (
              <tr key={e.day}>
                <td>{e.day}</td>
                <td>{e.published}</td>
                <td>
                  {Object.entries(e.changes).map(([k, n]) => (
                    <div key={k}>
                      {k}　{n}
                    </div>
                  ))}
                  {!Object.keys(e.changes).length && '未取得'}
                </td>
                <td>{e.intervals}</td>
                <td>{e.missing}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {!periods.size && <p>{tr('尚无可统计的投递或读数。')}</p>}
      </details>
      <h3>{tr('作品与投递')}</h3>
      <div className="tm-list">
        {deliveries.map((d) => (
          <article key={d.id}>
            <strong>
              {d.label || d.platform} · {d.ownerId}
            </strong>
            <small>
              {tr('计划 ')}
              {day(d.scheduledAt, value.timeZone)} ·{' '}
              {d.actualAt ? '发布 ' + day(d.actualAt, value.timeZone) : '尚无平台确认'}
            </small>
            <footer>
              <button className="md-btn" onClick={() => openArtifact(d.artifactId, d.artifactVersion)}>{tr('打开成品')} v{d.artifactVersion}</button>
              {d.status === 'sent' && d.actualAt && <button className="md-btn" onClick={() => select(d.id)}>
                {tr('单次投递的曲线与读数')}
              </button>}
            </footer>
          </article>
        ))}
      </div>
      {op.error && <p role="alert">{op.error}</p>}
    </>
  )
}

export function ImportReadings({ base, revision, refresh, deliveries, onToggle }) {
  const [csv, setCsv] = React.useState(''),
    [result, setResult] = React.useState(null),
    [selected, pick] = React.useState({}),
    [repairs, correct] = React.useState({})
  const pending = useResource(base + '/metrics/pending', revision)
  const op = useOperation()
  async function submit() {
    const res = await write(base + '/metrics/import', 'POST', { csv })
    setResult(res)
    refresh()
  }
  return (
    <details onToggle={e=>onToggle?.(e.currentTarget.open)}>
      <summary>{tr('粘贴 CSV 补录或认领')}</summary>
      <form
        className="tm-fields"
        onSubmit={(e) => {
          e.preventDefault()
          op.run(submit)
        }}
      >
        <label>
          {tr('平台、帖子编号、频道、指标、累计值、实际读取时间')}
          <textarea
            value={csv}
            onChange={(e) => setCsv(e.target.value)}
            rows={4}
            placeholder="platform,postId,targetId,metric,value,observedAt"
          />
        </label>
        <button className="md-btn" disabled={op.busy || !csv.trim()}>{tr('检查并导入')}</button>
      </form>
      {result && (
        <div>
          <p>
            {tr('已入库 ')}
            {result.saved} 行，待认领 {result.pending?.length || 0} 行。
            {result.alreadyClaimed > 0 && '已跳过此前认领的 ' + result.alreadyClaimed + ' 行。'}
            {result.unchanged > 0 && '已跳过此前导入的 ' + result.unchanged + ' 行。'}
          </p>
          {result.errors?.map((item) => (
            <p key={item.line}>
              {tr('第 ')}
              {item.line} 行　{item.reason}
            </p>
          ))}
        </div>
      )}
      {(pending.value?.items || []).map((p) => (
        <article className="tm-tile" key={p.id}>
          <strong>{p.reason}</strong>
          <pre>{JSON.stringify(p.row, null, 2)}</pre>
          <label>
            {tr('关联到本人的平台投递')}
            <select
              value={selected[p.id] || ''}
              onChange={(e) => pick({ ...selected, [p.id]: e.target.value })}
            >
              <option value="">{tr('选择目标')}</option>
              {deliveries.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.id} · {d.label}
                </option>
              ))}
            </select>
          </label>
          {[
            ['metric', '指标'],
            ['value', '累计值'],
            ['observedAt', '实际时间（含 UTC 时差）']
          ].map(([k, v]) => (
            <label key={k}>
              {v}
              <input
                value={repairs[p.id]?.[k] ?? p.row[k] ?? ''}
                onChange={(e) =>
                  correct({ ...repairs, [p.id]: { ...repairs[p.id], [k]: e.target.value } })
                }
              />
            </label>
          ))}
          <button className="md-btn"
            disabled={op.busy || !selected[p.id]}
            onClick={() =>
              op.run(async () => {
                await write(base + '/metrics/pending/' + enc(p.id), 'POST', {
                  ...repairs[p.id],
                  deliveryId: selected[p.id]
                })
                refresh()
              })
            }
          >
            {tr('认领读数')}
          </button>
        </article>
      ))}
      {op.error && <p role="alert">{op.error}</p>}
    </details>
  )
}
