const origin = 'https://aihot.news'
export function httpError(statusCode: number, message: string) {
  return Object.assign(new Error(message), { statusCode })
}

function publicUrl(value: unknown) {
  try {
    const url = new URL(String(value))
    return ['https:', 'http:'].includes(url.protocol) ? url.href : null
  } catch {
    return null
  }
}

export function feedUrl(query: string) {
  if (query.startsWith('github:')) {
    const repo = query.slice(7).trim()
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || repo.includes('..'))
      throw httpError(400, 'GitHub 订阅格式为 github:组织名/仓库名')
    return new URL('https://api.github.com/repos/' + repo + '/releases?per_page=15')
  }
  if (!query) return new URL('/api/v1/hot-topics', origin)
  if (query === '日报') return new URL('/api/v1/dailies/latest', origin)
  const url = new URL('/api/v1/items', origin)
  url.search = new URLSearchParams({
    mode: 'selected',
    window: '7d',
    by: 'published',
    limit: '35',
    ...(query === '教程' ? { category: 'tip' } : { q: query })
  }).toString()
  return url
}

export function mapHotspots(payload, fetchedAt: string) {
  if (payload?.report?.date && payload.report.links?.aihot) {
    const day = payload.report
    return [
      {
        id: 'daily-' + day.date,
        title: day.lead?.title || 'AIHOT 日报 ' + day.date,
        summary: day.lead?.leadParagraph || '',
        url: publicUrl(day.links.aihot),
        source: 'AIHOT 日报',
        provider: 'AIHOT',
        publishedAt: day.generatedAt || null,
        latestAt: null,
        canonical: publicUrl(day.links.aihot),
        fetchedAt,
        rank: null,
        attribution: day.attribution || null
      }
    ]
  }
  if (!Array.isArray(payload?.items)) throw new Error('AIHOT 响应缺少列表')
  return payload.items
    .filter((row) => row.id != null && typeof row.title === 'string')
    .map((row) => ({
      id: String(row.id),
      title: row.title,
      image: publicUrl(row.image || row.coverUrl || row.thumbnail),
      summary: row.summary || '',
      provider: 'AIHOT',
      url: publicUrl(row.links?.original) || publicUrl(row.links?.aihot),
      source: row.source?.name || 'AIHOT',
      canonical: publicUrl(row.links?.aihot),
      publishedAt: row.publishedAt || null,
      latestAt: row.latestAt || null,
      discoveredAt: row.discoveredAt || null,
      storyId: row.storyPublicId || null,
      fetchedAt,
      rank: row.rank ?? null,
      attribution: row.attribution ?? null
    }))
}

export async function readHotspots(pool, query: string, refresh = false, request = fetch) {
  const term = query.trim()
  if (term.length > 150) throw httpError(400, '搜索词过长')
  const key = feedUrl(term).href
  await pool.query('INSERT INTO desk_feed_cache(feed_key) VALUES($1) ON CONFLICT DO NOTHING', [key])
  const due = await pool.query(
    `UPDATE desk_feed_cache SET next_fetch=now()+interval '65 seconds'
    WHERE feed_key=$1 AND next_fetch<=now() RETURNING *`,
    [key]
  )
  if (due.rowCount) {
    const old = due.rows[0]
    try {
      const res = await request(key, {
        headers: {
          'User-Agent': 'aihot-api/2.0.0 TeamMediaDesk',
          ...(old.etag ? { 'If-None-Match': old.etag } : {})
        },
        signal: AbortSignal.timeout(15000)
      })
      if (res.status === 304 && old.succeeded_at) {
        await pool.query(`UPDATE desk_feed_cache SET succeeded_at=now(),error=NULL WHERE feed_key=$1`, [
          key
        ])
      } else if (!res.ok) {
        const wait = Number(res.headers.get('retry-after'))
        if (Number.isFinite(wait) && wait > 0)
          await pool.query(
            `UPDATE desk_feed_cache SET next_fetch=now()+$2::int*interval '1 second' WHERE feed_key=$1`,
            [key, Math.min(86400, Math.ceil(wait))]
          )
        throw new Error('AIHOT HTTP ' + res.status)
      } else {
        const payload = await res.json(),
          now = new Date().toISOString()
        const items = term.startsWith('github:')
          ? payload
              .filter((r) => !r.draft && r.id && r.html_url)
              .map((r) => ({
                id: 'gh-' + r.id,
                title: r.name || r.tag_name,
                summary: String(r.body || '').slice(0, 450),
                url: publicUrl(r.html_url),
                provider: 'GitHub',
                source: term.slice(7),
                publishedAt: r.published_at || null,
                fetchedAt: now,
                rank: null
              }))
          : mapHotspots(payload, now)
        await pool.query(
          `UPDATE desk_feed_cache SET succeeded_at=now(),items=$2::jsonb,etag=$3,error=NULL WHERE feed_key=$1`,
          [key, JSON.stringify(items), res.headers.get('etag')]
        )
      }
    } catch (error) {
      await pool.query('UPDATE desk_feed_cache SET error=$2 WHERE feed_key=$1', [key, error.message])
    }
  }
  const {
    rows: [row]
  } = await pool.query('SELECT * FROM desk_feed_cache WHERE feed_key=$1', [key])
  if (!row.succeeded_at || Date.now() - new Date(row.succeeded_at).getTime() > 7 * 86400000)
    throw httpError(503, row.error || '热点正在更新，请稍后刷新')
  return {
    items: row.items,
    lastSuccess: row.succeeded_at,
    error: row.error,
    refreshed: refresh && !!due.rowCount
  }
}

export function subscriptionTerms(query: string) {
  const list = [
    ...new Set(
      query
        .split(/[；\n]/)
        .map((t) => t.trim())
        .filter(Boolean)
    )
  ]
  if (list.length > 8) throw httpError(400, '每个团队最多设置八个方向')
  return list.length ? list : ['']
}
export async function teamFeed(pool, query: string, refresh = false) {
  const terms = subscriptionTerms(query)
  if (terms.length === 1) return readHotspots(pool, terms[0], refresh)
  const items = new Map(),
    errors = [],
    times = []
  for (const term of terms) {
    try {
      const feed = await readHotspots(pool, term, refresh)
      times.push(new Date(feed.lastSuccess).getTime())
      if (feed.error) errors.push(term + '：' + feed.error)
      for (const row of feed.items) items.set(row.provider + ' ' + row.id, row)
    } catch (error) {
      errors.push(term + '：' + error.message)
    }
  }
  if (!times.length) throw httpError(503, errors.join('；'))
  return {
    items: [...items.values()],
    lastSuccess: new Date(Math.min(...times)),
    error: errors.join('；') || null
  }
}
export async function searchWeb(query: string, request = fetch, token = process.env.TAVILY_API_KEY) {
  if (!token) throw httpError(503, '服务端未配置 Tavily 搜索')
  if (!query.trim() || query.length > 150) throw httpError(400, '请输入 1 至 150 字的临时搜索词')
  const res = await request('https://api.tavily.com/search', {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(20000),
    headers: {
      Authorization: 'Bearer ' + token,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      query,
      search_depth: 'basic',
      max_results: 10,
      include_answer: false,
      include_published_date: true
    })
  })
  if (!res.ok) throw httpError(502, 'Tavily HTTP ' + res.status)
  const now = new Date().toISOString(),
    payload = await res.json()
  if (!Array.isArray(payload?.results)) throw httpError(502, 'Tavily 响应缺少结果列表')
  return {
    items: payload.results.slice(0, 10)
      .filter((r) => publicUrl(r?.url))
      .map((r) => ({
        id: r.url,
        url: publicUrl(r.url),
        provider: 'Tavily',
        title: r.title || r.url,
        source: new URL(r.url).hostname,
        summary: String(r.content || '').slice(0, 500),
        publishedAt: r.published_date || null,
        fetchedAt: now,
        rank: null
      })),
    lastSuccess: now,
    error: null
  }
}
