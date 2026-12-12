import { createHash } from 'node:crypto'
import type { HotRow } from './hotspot-sources.ts'

type Board = { items: HotRow[], asOf: string }
type Boards = Record<string, Board>
type Reference = { source: string, title: string, url: string }
type EditionHistory = {
  id: string
  reason?: string
  newAt?: string | null
  observedAt?: string | null
  earlierFeaturedAt?: string
  earlierEvidenceAt?: string
  earlierReason?: string
}
const evidenceTime = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
})
const day = 86400000
const labels: Record<string, string> = {
  aihot: 'AIHOT 事件榜', 'aihot-news': 'AIHOT 资讯',
  'github-day': 'GitHub 日榜', 'github-week': 'GitHub 周榜',
  'dsh-stars': 'DSH 插件 Star 涨势榜', 'dsh-downloads': 'DSH 昨日下载榜',
  'dsh-growth': 'DSH 下载增长榜', 'dsh-popular':'DSH 近期热门', 'dsh-discover':'DSH 新发现', hn: 'Hacker News'
}

function webUrl(value?: string | null) {
  try {
    const url = new URL(value || '')
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return
    for (const key of [...url.searchParams.keys()]) {
      if (/^(utm_.+|fbclid|gclid)$/i.test(key)) url.searchParams.delete(key)
    }
    return url
  } catch { return }
}

function repository(value?: string | null) {
  const match = /^(?:https?:\/\/github\.com\/)?([\w.-]+\/[\w.-]+)\/?$/i.exec(value || '')
  return match?.[1].replace(/\.git$/i, '').toLowerCase()
}

function releaseRepo(url?: URL) {
  return url?.hostname === 'github.com' && /^\/([^/]+\/[^/]+)\/releases\/tag\/[^/]+/.test(url.pathname)
    ? repository(url.pathname.split('/').slice(1, 3).join('/')) : undefined
}

function articleUrl(url?: URL) {
  if (!url) return
  // A shared home, channel or repository is not evidence of a shared story.
  if (url.hostname === 'github.com' && !releaseRepo(url)
    && !/^\/[^/]+\/[^/]+\/(issues|pull|discussions|commit)\/[^/]+/.test(url.pathname)) return
  if (url.hostname === 'news.ycombinator.com' && !(url.pathname === '/item' && url.searchParams.has('id'))) return
  if (/^(www\.)?(x\.com|twitter\.com)$/.test(url.hostname) && !/\/status\/\d+/.test(url.pathname)) return
  if (/^\/(?:en\/|zh\/)?(?:news|blog|feed|topics|trending|releases|search|archive|authors?|tags?)\/?$/i.test(url.pathname)) return
  if (url.pathname === '/' && !url.searchParams.has('p')) return
  return url.href
}

export function hotspotIdentity(board: string, row: HotRow) {
  const url = webUrl(row.eventUrl || row.url)
  const repo = repository(row.repo) || repository(url?.href) || releaseRepo(url)
  if (board.startsWith('github-')) return { key: 'repo:' + (repo || row.id), repo }
  if (board.startsWith('dsh-')) {
    const key = row.packageName ? 'npm:' + row.packageName : row.pluginId ? 'dsh:' + row.pluginId : board + ':' + row.id
    return { key, repo }
  }
  if (board === 'aihot' && row.storyId && !articleUrl(webUrl(row.eventUrl))) {
    return { key: 'story:' + row.storyId, repo }
  }
  const article = articleUrl(url)
  return { key: article ? 'article:' + article : board + ':' + row.id, repo }
}

function within(timestamp: string | undefined | null, now: number, limit = day) {
  const age = now - Date.parse(timestamp || '')
  return age >= 0 && age < limit
}

function evidence(board: string, row: HotRow, rank: number, fresh: boolean,
  oldRank: number | undefined, priorHasTen: boolean, now: number) {
  const downloadPeriod = (board === 'dsh-downloads' || board === 'dsh-growth') && row.windowEnd
  const name = downloadPeriod
    ? (board === 'dsh-downloads' ? 'DSH 下载榜' : labels[board]) + '（' + downloadPeriod + ' UTC）'
    : labels[board]
  const facts: string[] = []
  let priority = 0
  const ranked = board !== 'aihot-news' && board !== 'dsh-discover'
  const top = ranked && rank <= 10
  if (fresh) {
    const rise = oldRank === undefined ? 0 : oldRank - rank
    // A five-place jump near the top matters more than 498 → 493 in a large directory.
    const climbed = oldRank !== undefined && rise >= 5 && (rank <= 20 || rise >= oldRank / 3)
    if (ranked && (climbed || (top && oldRank !== undefined && oldRank > 10))) {
      facts.push(name + '从第 ' + oldRank + ' 升至第 ' + rank)
      priority = 3
    } else if (top && priorHasTen && oldRank === undefined) {
      facts.push('较上次记录新进' + name + '前十，现列第 ' + rank)
      priority = 3
    }
    if (board === 'aihot-news' && within(row.publishedAt, now)) {
      const official = row.firstParty || releaseRepo(webUrl(row.eventUrl || row.url))
      facts.push(official ? '近 24 小时有发布方原文' : '原文发表于近 24 小时')
      priority = Math.max(priority, official ? 4 : 2)
    }
    if (board === 'aihot' && within(row.latestAt, now)) {
      facts.push('近 24 小时有后续报道')
      priority = Math.max(priority, 2)
    }
    if (board === 'hn' && top && within(row.publishedAt, now)) {
      facts.push('近 24 小时提交至 Hacker News')
      priority = Math.max(priority, 2)
    }
    if (board === 'dsh-growth' && top && Number(row.metric) > 0) {
      facts.push('近 7 天比前 7 天多 ' + row.metric!.toLocaleString('zh-CN') + ' 次下载')
      priority = Math.max(priority, 2)
    }
    if (top && rank <= 3 && oldRank === undefined && !priorHasTen) priority = Math.max(priority, 1)
  }
  if (top && !facts.some(f => f.includes(name) && f.includes('第 '))) facts.push(name + '第 ' + rank)
  if (board === 'dsh-discover' && fresh) {
    facts.push(row.reason || '按用途发现的插件，尚未人工评测')
    priority = Math.max(priority, 1)
  }
  const candidate = top || priority >= 3 || (board === 'dsh-discover' && fresh && rank <= 10) ||
    (board === 'aihot-news' && fresh && within(row.publishedAt, now) && (rank <= 10 || row.selected || Number(row.score) >= 80))
  return { priority, facts, candidate }
}

function readBoard(key: string, current: Board, prev: Board | undefined, now: number) {
  const stamp = Date.parse(current.asOf)
  const elapsed = stamp - Date.parse(prev?.asOf || '')
  const comparable = elapsed > 0 && elapsed < 3 * day
  const ranks = new Map(comparable ? prev!.items.map((r, i) => [r.id, r.rank || i + 1] as const) : [])
  const priorHasTen = new Set([...ranks.values()].filter(n => n >= 1 && n <= 10)).size === 10
  // Plugin statistics normally lag one completed UTC day.
  const maxAge = key.startsWith('dsh-') ? 2 * day : 36 * 3600000
  const fresh = within(current.asOf, now, maxAge)
  return current.items.map((row, index) => {
    const rank = row.rank || index + 1
    const id = hotspotIdentity(key, row)
    const info = evidence(key, row, rank, fresh, ranks.get(row.id), priorHasTen, now)
    return { board: key, row, rank, fresh, asOf: current.asOf, ...id, ...info }
  })
}

type Observation = ReturnType<typeof readBoard>[number]
const topicId = (key: string) => 'topic-' + createHash('sha256').update(key).digest('hex').slice(0, 32)
const family = (board: string) => board.startsWith('github-') || board === 'dsh-stars' ? 'stars'
  : board.startsWith('dsh-') ? 'downloads' : board.startsWith('aihot') ? 'aihot' : board

function summarize(records: Observation[], related: Observation[]) {
  // Prefer the publisher date to a forum submission timestamp when both cover one article.
  const ordered = [...records].sort((a, b) => Number(b.board === 'aihot-news') - Number(a.board === 'aihot-news')
    || b.priority - a.priority || a.rank - b.rank || a.board.localeCompare(b.board))
  const lead = ordered[0]
  const all = [...ordered, ...related]
  const references = new Map<string, Reference>()
  for (const { row, board } of all) {
    const url = webUrl(board === 'hn' ? row.discussionUrl || row.url : row.url)
    if (url) references.set(board + ' ' + url.href, { source: labels[board], title: row.title, url: url.href })
  }
  const current = ordered.filter(r => r.fresh)
  const qualifying = current.filter(r => r.candidate)
  const families = new Set(qualifying.map(r => family(r.board)))
  const facts = new Set(ordered.flatMap(r => r.facts))
  let priority = Math.max(...records.map(r => r.priority))
  if (families.size > 1 && priority >= 2) {
    priority = Math.max(priority, 4)
    facts.add('同一条目同时见于' + [...new Set(qualifying.map(r => labels[r.board]))].join('、'))
  }
  for (const obs of related) facts.add('同一仓库位列' + labels[obs.board] + '第 ' + obs.rank)
  const signals = [...facts]
  const bestRank = Math.min(...(current.length ? current : records).map(r => r.rank))
  const id = topicId(lead.key)
  const topic = { ...lead.row, id, boardKey: lead.board, observedAt: lead.row.observedAt || lead.asOf,
    signals, reason: signals.join(' · '), references: [...references.values()], newAt: null as string | null }
  return {
    topic, priority, fresh: current.length > 0, bestRank, families: families.size,
    trendRepo: lead.board.startsWith('github-') ? lead.repo : undefined,
    referencedRepo: related[0]?.repo
  }
}

export function selectHotTopics(boards: Boards, previous: Boards, now: Date,
  priorFeatured: EditionHistory[] = [], earlierToday: EditionHistory[] = []) {
  const prior = new Map(priorFeatured.map((item, idx) => [item.id, { ...item, idx }]))
  const localDay = (time: number) => Math.floor((time + 8 * 3600000) / day)
  const history = new Map<string, EditionHistory>()
  for (const item of [...priorFeatured, ...earlierToday]) {
    if (!item.earlierFeaturedAt && !prior.has(item.id)) continue
    if (item.earlierFeaturedAt && localDay(Date.parse(item.earlierFeaturedAt)) !== localDay(now.getTime())) continue
    history.set(item.id, item)
  }
  const groups = new Map<string, Observation[]>()
  const repoTrends = new Map<string, Observation[]>()
  for (const board of Object.keys(labels)) {
    if (!boards[board]) continue
    for (const obs of readBoard(board, boards[board], previous[board], now.getTime())) {
      // Unranked reporting can corroborate a selected story via its exact source link.
      if (!obs.candidate && !obs.key.startsWith('article:') && (!history.size || !history.has(topicId(obs.key)))) continue
      const group = groups.get(obs.key) || []
      group.push(obs)
      groups.set(obs.key, group)
      if (obs.repo && obs.fresh && obs.board.startsWith('github-') && obs.rank <= 10) {
        const trends = repoTrends.get(obs.repo) || []
        trends.push(obs)
        repoTrends.set(obs.repo, trends)
      }
    }
  }
  const topics: ReturnType<typeof summarize>[] = []
  for (const records of groups.values()) {
    const qualifies = records.some(r => r.candidate)
    if (!qualifies && (!history.size || !history.has(topicId(records[0].key)))) continue
    const repo = records.find(r => r.key.startsWith('article:') && r.repo)?.repo
    const entry = summarize(records, repo ? repoTrends.get(repo) || [] : [])
    // History may keep a candidate visible but never qualifies an item for the front page.
    if (!qualifies) entry.priority = 0
    topics.push(entry)
  }
  topics.sort((a, b) => b.priority - a.priority || Number(b.fresh) - Number(a.fresh)
    || b.families - a.families || a.bestRank - b.bestRank
    || (prior.get(a.topic.id)?.idx ?? Infinity) - (prior.get(b.topic.id)?.idx ?? Infinity)
    || a.topic.id.localeCompare(b.topic.id))
  const featured: typeof topics = []
  const referenced = new Set<string>()
  for (const candidate of topics) {
    if (featured.length === 10 || candidate.priority === 0) break
    if (candidate.trendRepo && referenced.has(candidate.trendRepo)) continue
    if (candidate.referencedRepo) {
      referenced.add(candidate.referencedRepo)
      const duplicate = featured.findIndex(entry => entry.trendRepo === candidate.referencedRepo)
      if (duplicate >= 0) featured.splice(duplicate, 1)
    }
    featured.push(candidate)
  }
  const picked = new Set(featured.map(entry => entry.topic.id))
  const featuredCount = featured.length
  const items = [...featured, ...topics.filter(entry => !picked.has(entry.topic.id))].map(({ topic }, i) => {
    const old = history.get(topic.id)
    if (!old && i >= featuredCount) return topic
    const earlierFeaturedAt = old?.earlierFeaturedAt || old?.newAt || now.toISOString()
    const earlierEvidenceAt = old?.earlierEvidenceAt || old?.observedAt || topic.observedAt || earlierFeaturedAt
    const earlierReason = old?.earlierReason || old?.reason || topic.reason
    if (i < featuredCount) {
      if (prior.size) topic.newAt = old ? old.newAt || null : now.toISOString()
    } else {
      const stamp = evidenceTime.format(new Date(earlierEvidenceAt))
      const current = topic.rank ? labels[topic.boardKey] + '本期第 ' + topic.rank : '该条目仍见于' + labels[topic.boardKey]
      topic.reason = '今日较早入选。' + stamp + '（北京时间）的依据：' + earlierReason + '。' + current + '。'
    }
    return { ...topic, earlierFeaturedAt, earlierEvidenceAt, earlierReason }
  })
  return { items, featuredCount }
}
