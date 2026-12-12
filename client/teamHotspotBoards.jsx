import React from 'react'
import { day, enc, safeUrl, useResource } from './teamApi.js'
import { SourceImage } from './teamHotChinese.jsx'
import { tr } from './teamLocale.js'

const sources = [
  { title: '今日选题', boards: [['today', '今日选题']] },
  { title: 'AIHOT', boards: [['aihot', '热门事件'], ['aihot-news', '近期资讯']] },
  { title: 'GitHub 趋势', boards: [['github-day', '日榜'], ['github-week', '周榜']] },
  { title: 'DSH 插件', boards: [['dsh-stars', '社区 Star 周涨势'], ['dsh-popular', '近期热门'], ['dsh-discover', '新发现']] },
  { title: 'Hacker News', boards: [['hn', '当前热榜']] }
]
const boardNames = Object.fromEntries(sources.flatMap(group => group.boards.map(([key, title]) =>
  [key, group.title === title ? title : group.title + ' · ' + title]
)))
const searchSources = { all: '全部来源', aihot: 'AIHOT', github: 'GitHub 趋势', dsh: 'DSH 插件', hn: 'Hacker News' }
const matchedFields = { title: '标题', identifier: '项目或包名', summary: '摘要', excerpt: '已收录原文', source: '来源' }

export function SearchFilters({ counts, selected, query, total, onChange }) {
  return <div className="hb-search-results">
    <h3>{tr('搜索结果')} <span>“{query}”</span> {Number.isInteger(total) && <small>· {total} {tr('条')}</small>}</h3>
    <div className="md-chips hb-source-filter" role="group" aria-label={tr('筛选搜索来源')}>
      {Object.entries(searchSources).map(([key, label]) =>
        <button type="button" key={key} className={selected === key ? 'is-on' : ''} aria-pressed={selected === key}
          onClick={() => onChange(key)}>{tr(label)}{Number.isInteger(counts?.[key]) && ' · ' + counts[key]}</button>)}
    </div>
  </div>
}

function SearchAppearances({ appearances }) {
  if (!appearances?.length) return null
  return <ul aria-label={tr('最近上榜记录')} className="hb-appearances">{appearances.map(entry => {
    const label = boardNames[entry.boardKey] || searchSources[entry.sourceKey]
    const stamp = hotTime(entry.asOf)
    return <li key={entry.boardKey}>{[label, entry.rank > 0 && tr('第 {rank} 名').replace('{rank}', entry.rank), stamp]
      .filter(Boolean).join(' · ')}</li>
  })}</ul>
}
const clock = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
})
export function hotTime(value) {
  if (!value) return ''
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value
  const time = new Date(value)
  return Number.isFinite(time.getTime()) ? clock.format(time) + ' 北京时间' : ''
}

export function BoardNavigation({ board, onChange }) {
  const current = sources.find(group => group.boards.some(([key]) => key === board))
  return <>
    <nav className="hb-navigation" aria-label="热点来源">
      <div className="md-seg hb-source-buttons">
        {sources.map(group => <button type="button" key={group.title} className={group === current ? 'is-on' : ''}
          aria-pressed={group === current} onClick={() => onChange(group.boards[0][0])}>{group.title}</button>)}
        <button type="button" className={board === 'demands' ? 'is-on' : ''} aria-pressed={board === 'demands'}
          onClick={() => onChange('demands')}>需求池</button>
      </div>
    </nav>
    {current?.boards.length > 1 && <div className="md-chips hb-subnav" role="group" aria-label={current.title + '榜单'}>
      {current.boards.map(([key, label]) => <button key={key} type="button" aria-pressed={board === key}
        className={board === key ? 'is-on' : ''} onClick={() => onChange(key)}>{label}</button>)}
    </div>}
  </>
}

function Rank({ value }) {
  if (!Number.isInteger(value) || value < 1) return null
  return <span className={'hb-rank hb-rank-' + (value <= 3 ? value : 'plain')} role="img" aria-label={'第 ' + value + ' 名'}>
    {value <= 10 && <svg aria-hidden="true" viewBox="0 0 36 36">
      <path d="M18 2.5 23 12.5 34 14.1 26 21.8 27.9 32.8 18 27.6 8.1 32.8 10 21.8 2 14.1 13 12.5Z" />
    </svg>}
    <b aria-hidden="true">{value}</b>
  </span>
}

export function rowDates(item, board, asOf) {
  const dates = []
  const add = (label, time) => {
    const stamp = hotTime(time)
    if (stamp) dates.push(label + ' ' + stamp)
  }
  if (item.publishedAt) add(board === 'hn' ? 'HN 发帖' : '原文发布', item.publishedAt)
  if (item.latestAt) add('最近进展', item.latestAt)
  if (item.reportedAt) add('报道时间', item.reportedAt)
  if (!item.publishedAt && item.discoveredAt) add(board.startsWith('dsh-') ? '目录收录' : 'AIHOT 收录', item.discoveredAt)
  if (item.windowStart && item.windowEnd) {
    const start = day(item.windowStart, 'UTC'), end = day(item.windowEnd, 'UTC')
    const npmWindow = board === 'dsh-downloads' || board === 'dsh-growth'
    if (start && end) dates.push('统计 ' + start + (end === start ? '' : ' 至 ' + end) + (npmWindow ? ' UTC' : ''))
  }
  if (!dates.length) add('榜单记录于', item.observedAt || asOf || item.fetchedAt)
  if (!item.publishedAt && ['aihot-news', 'legacy', 'story'].includes(board) && !item.storyId && !item.latestAt) {
    dates.push('原文日期未知')
  }
  return dates.join(' · ')
}

function rowMetrics(item) {
  const values = []
  if (Number.isFinite(item.metric) && item.metricLabel) values.push(item.metricLabel + ' ' + item.metric.toLocaleString('zh-CN'))
  if (Number.isFinite(item.totalStars)) values.push('累计 Star ' + item.totalStars.toLocaleString('zh-CN'))
  if (Number.isFinite(item.currentDownloads) && Number.isFinite(item.previousDownloads)) {
    values.push('近七日 ' + item.currentDownloads.toLocaleString('zh-CN') + ' 次，前七日 ' + item.previousDownloads.toLocaleString('zh-CN') + ' 次')
  }
  if (Number.isFinite(item.score) && item.boardKey === 'hn' && item.score !== item.metric) values.push(item.score + ' 分')
  if (Number.isFinite(item.comments)) values.push(item.comments + ' 条评论')
  return values.join(' · ')
}

function highlightMatch(text, query) {
  const words = query.trim().split(/\s+/u).filter(Boolean).map(word => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  if (!words.length) return text
  return text.split(new RegExp('(' + words.join('|') + ')', 'ig')).map((part, index) =>
    index % 2 ? <mark key={index}>{part}</mark> : part)
}

export function BoardRow({ item, board, asOf, previousAsOf, editionDate, sentence, image, busy, query = '', onView, onCollect, onMaterial, onSentence }) {
  const today = board === 'today'
  const search = board === 'search'
  const origin = item.sourceBoard || item.boardKey || board
  const metrics = rowMetrics(item)
  const date = rowDates(item, origin, asOf)
  const source = search ? (item.sourceKeys || []).map(key => searchSources[key]).filter(Boolean).join('、') || item.source
    : today ? boardNames[origin] || item.source : item.source
  const intro = search ? item.snippet || item.summary : item.reason || sentence || item.summary
  const hasPrevious = !today && !search && origin !== 'dsh-discover' && Number.isInteger(item.previousRank) && item.previousRank > 0 && Number.isInteger(item.rank)
  const moved = hasPrevious ? item.previousRank - item.rank : 0
  return <article className="hb-row">
    {!today && !search && origin !== 'dsh-discover' && <Rank value={item.rank} />}
    <div className="hb-row-body">
      <div className="hb-row-meta">
        {source && <span>{source}</span>}
        {hasPrevious && <span title={['上期第 ' + item.previousRank + ' 名', hotTime(item.previousAsOf || previousAsOf)].filter(Boolean).join(' · ')}>
          {moved === 0 ? '较上期持平' : '较上期' + (moved > 0 ? '升 ' : '降 ') + Math.abs(moved) + ' 名'}
        </span>}
        {today && item.newAt && day(item.newAt) === editionDate && <span className="hb-new">新入选 {hotTime(item.newAt).slice(11, 16)}</span>}
        {date && <span>{date}</span>}
      </div>
      <button type="button" className="tm-link hb-row-title" onClick={onView}>{item.title}</button>
      {intro && <p className="hb-summary">{search && matchedFields[item.matchedField] &&
        <strong>{tr(matchedFields[item.matchedField])} · </strong>}{search ? highlightMatch(intro, query) : intro}</p>}
      {sentence && (search || item.reason) && sentence !== intro && <p className="hb-summary">{sentence}</p>}
      {!search && origin === 'dsh-discover' && item.summary && item.summary !== intro && <p className="hb-summary">{item.summary}</p>}
      {search && <SearchAppearances appearances={item.appearances} />}
      {metrics && <span className="hb-metrics">{metrics}</span>}
      {item.metricNote && <p className="hb-notice">{item.metricNote}</p>}
      <div className="hb-row-actions">
        <button type="button" className="md-btn is-small" disabled={busy} onClick={onCollect}>加入我的灵感</button>
        <button type="button" className="md-btn is-small" disabled={busy} onClick={onMaterial}>{tr('加入灵感并整理素材')}</button>
        {safeUrl(item.url) && <button type="button" className="hb-text-button" disabled={busy} onClick={onSentence}>用我的 AI 提炼一句话</button>}
      </div>
    </div>
    {image && <SourceImage url={image} />}
  </article>
}

export function BoardPages({ page, total, search, onChange }) {
  const pages = Math.ceil(total / 10)
  if (pages <= 1) return null
  return <nav className="hb-pagination" aria-label={search ? tr('搜索结果分页') : '榜单分页'}>
    <button type="button" className="md-btn is-small" disabled={page <= 1} onClick={() => onChange(page - 1)}>上一页</button>
    <span aria-live="polite">第 {page} / {pages} 页 · 共 {total} 条</span>
    <button type="button" className="md-btn is-small" disabled={page >= pages} onClick={() => onChange(page + 1)}>下一页</button>
  </nav>
}

export function RelatedReports({ base, item, onReport }) {
  const story = useResource(item.storyId ? base + '/hotspots/stories/' + enc(item.storyId) : null, 0)
  return <>
    {item.reason && <p className="hb-detail-reason"><strong>入选理由　</strong>{item.reason}</p>}
    {item.references?.length > 0 && <section className="hb-references">
      <h3>相关来源</h3>
      <ul>{item.references.filter(ref => safeUrl(ref.url)).map(ref =>
        <li key={ref.url + ref.source}><a href={safeUrl(ref.url)} target="_blank" rel="noreferrer">{ref.source} · {ref.title}</a></li>
      )}</ul>
    </section>}
    {safeUrl(item.discussionUrl) && <p><a href={safeUrl(item.discussionUrl)} target="_blank" rel="noreferrer">在 Hacker News 查看讨论</a></p>}
    {item.storyId && <section className="hb-references"><h3>事件报道</h3>
      {story.value?.firstReportAt && <small>最早收录的报道 {hotTime(story.value.firstReportAt)}</small>}
      {story.error ? <p role="alert">{story.error}</p> : !story.value ? <p>正在读取报道…</p>
        : !story.value.items.length ? <p>目前没有可展示的报道。</p> : <ul>{story.value.items.map(report => <li key={report.id}>
          {safeUrl(report.url) ? <button type="button" className="tm-link" onClick={() => onReport(report)}>{report.title}</button> : report.title}
          <small>{[report.source, rowDates(report, 'story')].filter(Boolean).join(' · ')}</small>
        </li>)}</ul>}
    </section>}
  </>
}
