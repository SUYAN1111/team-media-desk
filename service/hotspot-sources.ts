import { httpError } from './jobs-feed.ts'
import { popularPlugins, discoverPlugins, feedFailure, type DiscoveryStore } from './hotspot-sources-plugins.ts'
import { getSourceResponse, readJson, iso, mapLimited, webUrl, type RequestFn } from './hotspot-sources-common.ts'

export interface HotRow {
  id: string
  title: string
  url: string
  source: string
  provider: string
  summary?: string
  rank?: number
  publishedAt?: string | null
  latestAt?: string | null
  reportedAt?: string | null
  discoveredAt?: string | null
  observedAt?: string | null
  windowStart?: string | null
  windowEnd?: string | null
  metric?: number | null
  metricLabel?: string
  score?: number
  comments?: number
  change?: number
  reason?: string
  eventUrl?: string
  repo?: string
  version?: string
  storyId?: string
  image?: string
  pluginId?: string
  packageName?: string
  totalStars?: number
  previousDownloads?: number
  currentDownloads?: number
  discussionUrl?: string
  canonical?: string
  firstParty?: boolean
  selected?: boolean
  attribution?: unknown
  metricNote?: string
  discoveryCategory?: string
}

export interface HotBoard { items: HotRow[], asOf: string, notice?: string, nextRefreshSeconds?: number, verifiedTotal?: number }

function plainText(html: string) {
  const entities: Record<string,string> = { '&amp;': '&', '&quot;': '"', '&#39;': "'", '&lt;': '<', '&gt;': '>' }
  return html.replace(/<p\b[^>]*>/gi, '\n').replace(/<[^>]*>/g, '')
    .replace(/&(amp|quot|#39|lt|gt);/g, c => entities[c]).trim()
}

function list(data: any) {
  if (!Array.isArray(data?.items)) throw new Error('来源响应缺少条目列表')
  return data.items
}

const aihot = 'https://aihot.news/api/v1'

function article(row: any): HotRow {
  const original = webUrl(row.links?.original), canonical = webUrl(row.links?.aihot)
  if (!row.id || !row.title || !(original || canonical)) throw new Error('AIHOT 条目缺少来源或标题')
  return {
    id: String(row.id), title: row.title, url: (original || canonical)!,
    provider: 'AIHOT', source: row.source?.name || 'AIHOT', summary: row.summary || '',
    eventUrl: original, canonical, attribution: row.attribution,
    image: webUrl(row.image || row.coverUrl || row.thumbnail),
    publishedAt: iso(row.publishedAt), discoveredAt: iso(row.discoveredAt),
    firstParty: row.source?.firstParty === true, selected: row.selected === true,
    score: Number.isFinite(row.score) ? row.score : undefined
  }
}

async function aihotBoard(news: boolean, request: RequestFn): Promise<HotBoard> {
  const asOf = new Date().toISOString()
  if (!news) {
    const data = await readJson(request, aihot + '/hot-topics')
    return { asOf, items: list(data).map(row => ({
      ...article(row), rank: row.rank, latestAt: iso(row.latestAt),
      storyId: row.storyPublicId, observedAt: asOf
    })) }
  }
  const url = new URL(aihot + '/items?mode=all&window=24h&by=published&limit=100')
  const seen = new Set<string>(), items = new Map<string, HotRow>()
  while (true) {
    const page = await readJson(request, url.href)
    for (const row of list(page)) items.set(String(row.id), article(row))
    if (!page.page?.hasMore) break
    const cursor = page.page.nextCursor
    if (typeof cursor !== 'string' || !cursor || seen.has(cursor)) throw new Error('AIHOT 分页游标异常')
    seen.add(cursor)
    url.searchParams.set('cursor', cursor)
  }
  return { asOf, items: [...items.values()] }
}

export async function fetchHotStory(id: string, request: RequestFn = fetch) {
  if (!/^[a-z\d_-]{1,128}$/i.test(id)) throw httpError(400, '无效的事件编号')
  const { story } = await readJson(request, aihot + '/stories/' + id)
  if (!Array.isArray(story?.reports)) throw new Error('AIHOT 未返回事件报道')
  return {
    firstReportAt: iso(story.firstReportAt), latestAt: iso(story.latestAt), summary: story.digest || '',
    items: story.reports.map((row: any) => ({
      ...article(row), storyId: id, firstParty: row.source?.firstParty === true,
      // This particular upstream field can fall back to receipt time.
      publishedAt: null, reportedAt: iso(row.publishedAt)
    }))
  }
}

async function github(weekly: boolean, request: RequestFn): Promise<HotBoard> {
  const period = weekly ? 'weekly' : 'daily'
  try {
    const response = await getSourceResponse(request, 'https://github.com/trending?since=' + period, 'text/html')
    const asOf = iso(response.headers.get('date')) || new Date().toISOString()
    const html = await response.text()
    const articles = [...html.matchAll(/<article\b[^>]*\bBox-row\b[^>]*>([\s\S]*?)<\/article>/gi)]
    if (!articles.length) throw new Error('GitHub 官方榜单暂无可识别条目')
    const items = articles.map(([, article], i) => {
      const heading = /<h2\b[^>]*>([\s\S]*?)<\/h2>/i.exec(article)?.[1] || ''
      const repo = /\bhref="\/([\w.-]+\/[\w.-]+)"/.exec(heading)?.[1]
      const gain = /([\d,]+)\s+stars?\s+(?:today|this week)\b/i.exec(article)?.[1]
      const total = /href="[^"]+\/stargazers"[^>]*>([\s\S]*?)<\/a>/i.exec(article)?.[1]
        .replace(/<svg\b[\s\S]*?<\/svg>/gi,'').trim()
      if (!repo || !gain || !total || !/^[\d,]+$/.test(total)) throw new Error('GitHub 官方页排名字段不完整')
      const description = /<p\b[^>]*>([\s\S]*?)<\/p>/i.exec(article)?.[1] || ''
      const summary = plainText(description)
      return { id: repo, repo, title: repo, url: 'https://github.com/' + repo, summary,
        provider: 'GitHub', source: 'GitHub Trending', rank: i + 1, totalStars: Number(total.replaceAll(',','')),
        metric: Number(gain.replaceAll(',','')), metricLabel: weekly ? '本周新增 Star' : '今日新增 Star', observedAt: asOf }
    })
    return { items, asOf, notice: 'GitHub Trending 官方' + (weekly ? '周榜' : '日榜') }
  } catch {
    // Use the complete dated archive if the live page is unavailable or its markup has changed.
  }
  const data = await readJson(request, 'https://gitstock.org/api/v1/github/trending?period=' + period)
  if (data.period !== period || !/^\d{4}-\d{2}-\d{2}$/.test(data.date) || !iso(data.date))
    throw new Error('GitHub Trending 快照缺少有效榜期')
  const items = list(data).map((row: any) => {
    const url = webUrl(row.github_url)
    if (!url || !row.owner || !row.repo || !Number.isInteger(row.rank)) throw new Error('GitHub 榜单条目无效')
    const repo = row.owner + '/' + row.repo
    return {
      id: repo, title: repo, repo, url, provider: 'GitHub', source: 'GitHub Trending',
      summary: row.description || '', rank: row.rank, totalStars: row.stars,
      metric: row.stars_gained, metricLabel: weekly ? '本周新增 Star' : '今日新增 Star',
      observedAt: row.captured_at > 0 ? new Date(row.captured_at * 1000).toISOString() : iso(data.date)
    }
  }).sort((a,b) => a.rank-b.rank)
  return {
    asOf: items[0]?.observedAt || iso(data.date)!, items,
    notice: 'GitHub 官方 Trending 排名 · GitStock 快照（UTC ' + data.date + '）'
  }
}

async function starTrend(request: RequestFn): Promise<HotBoard> {
  const data = await readJson(request, 'https://cdn.dsh.so/data/star-trend.json')
  const asOf = iso(data.snapshotDate) || iso(data.window?.end) || iso(data.generatedAt)
  if (!asOf) throw new Error('DSH 社区榜缺少统计日期')
  const items = list(data).map(row => {
    const url = webUrl(row.url)
    if (!url || !row.id || !Number.isInteger(row.rank)) throw new Error('社区榜条目无效')
    return {
      id: row.id, pluginId: row.id, title: row.name || row.id, url, provider: 'DSH', source: 'dsh.so 社区榜',
      version: typeof row.version === 'string' ? row.version : undefined,
      rank: row.rank, totalStars: row.toStars, metric: row.deltaStars, metricLabel: '区间新增 Star',
      windowStart: row.fromDate || data.baselineDate, windowEnd: row.toDate || data.snapshotDate,
      observedAt: asOf
    }
  }).sort((a,b) => a.rank-b.rank)
  return { asOf, items, notice: '来源 dsh.so · 按各条目实际统计窗口排序' }
}

async function hackerNews(request: RequestFn): Promise<HotBoard> {
  const base = 'https://hacker-news.firebaseio.com/v0', asOf = new Date().toISOString()
  const deadline = AbortSignal.timeout(30000)
  const bounded: RequestFn = (url, init = {}) => {
    const signal = AbortSignal.any([deadline, AbortSignal.timeout(8000), ...(init.signal ? [init.signal] : [])])
    signal.throwIfAborted()
    return request(url, {...init,signal})
  }
  let ids
  try { ids = await readJson(bounded, base + '/topstories.json') }
  catch (error) { throw feedFailure(error, 'Hacker News') }
  if (!Array.isArray(ids) || !ids.every(id => Number.isSafeInteger(id) && id > 0)) throw new Error('HN 热榜响应异常')
  let failed = 0
  const selected = [...new Set<number>(ids)].slice(0,30)
  const records = await mapLimited(selected, 4, async (id, i): Promise<HotRow | undefined> => {
    try {
      const row = await readJson(bounded, base + '/item/' + id + '.json')
      if (!row || row.deleted || row.dead) return
      if (!row.title || !row.time || row.id !== id) throw new Error('HN 详情不完整')
      const discussionUrl = 'https://news.ycombinator.com/item?id=' + id
      const original = webUrl(row.url)
      return {
        id: String(id), title: row.title, summary: plainText(row.text || '').slice(0, 1200),
        url: original || discussionUrl, discussionUrl,
        eventUrl: original || discussionUrl, source: 'Hacker News', provider: 'Hacker News',
        rank: i + 1, score: row.score, comments: row.descendants, observedAt: asOf,
        publishedAt: new Date(row.time * 1000).toISOString()
      }
    } catch { failed++; return }
  })
  const items = records.filter((item): item is HotRow => !!item)
  if (!items.length && failed) throw new Error('Hacker News 详情暂时无法读取，稍后重试')
  return { asOf, items, nextRefreshSeconds: failed ? 300 : 1800,
    notice:'只读取 Hacker News 当前前 30 条，保留来源名次。'+(failed ? '本次有 '+failed+' 条暂未取得，先展示已取得内容，5 分钟后再检查。' : '') }
}

export async function fetchHotBoard(key: string, request: RequestFn = fetch, store?: DiscoveryStore, now = new Date()): Promise<HotBoard> {
  switch (key) {
    case 'aihot': return aihotBoard(false, request)
    case 'aihot-news': return aihotBoard(true, request)
    case 'github-day': return github(false, request)
    case 'github-week': return github(true, request)
    case 'dsh-stars': return starTrend(request)
    case 'dsh-popular': return popularPlugins(request)
    case 'dsh-discover': return discoverPlugins(request, store, now)
    case 'hn': return hackerNews(request)
    default: throw httpError(400, '未知的热点榜单')
  }
}
