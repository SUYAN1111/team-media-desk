import { createHash } from 'node:crypto'
import { hotspotIdentity } from './hotspot-selection.ts'
import { httpError } from './jobs-feed.ts'

const boardSources = {
  aihot: 'aihot', 'aihot-news': 'aihot', 'github-day': 'github', 'github-week': 'github',
  'dsh-stars': 'dsh', 'dsh-downloads': 'dsh', 'dsh-growth': 'dsh', 'dsh-popular':'dsh', 'dsh-discover':'dsh', hn: 'hn'
}
const boardNames = {
  aihot: 'AIHOT 热门事件', 'aihot-news': 'AIHOT 近期资讯',
  'github-day': 'GitHub 趋势日榜', 'github-week': 'GitHub 趋势周榜',
  'dsh-stars': 'DSH 插件社区 Star 周涨势', 'dsh-downloads': 'DSH 插件昨日下载',
  'dsh-growth': 'DSH 插件下载增长（历史）', 'dsh-popular':'DSH 插件近期热门', 'dsh-discover':'DSH 插件新发现', hn: 'Hacker News 当前热榜'
}
const aliases = {
  aihot: 'AIHOT AI Hot AI 热榜 人工智能新闻',
  github: 'GitHub Trending GitHub 趋势 开源 仓库 repository repos',
  dsh: 'DSH DeepSeek Harness 插件 plugin plugins',
  hn: 'Hacker News HackerNews HN 黑客新闻'
}
const equivalents = [
  ['插件', '扩展', 'plugin', 'plugins', 'extension', 'extensions'],
  ['仓库', 'repository', 'repositories'],
  ['开源', 'open source', 'open-source', 'opensource']
]
const normalize = (text: string) => text.normalize('NFKC').toLowerCase().trim().replace(/\s+/gu, ' ')
const words = (...parts: unknown[]) => normalize(parts.filter(p => typeof p === 'string').join(' '))

// Called inside the transaction that accepted this complete source snapshot.
export async function archiveHotBoard(db, board: string, items: any[], asOf: Date | string, acquisition=null) {
  const source = boardSources[board]
  if (!source) return
  const records = new Map()
  for (const item of items) {
    if (item.id == null || typeof item.title !== 'string') continue
    const id = String(item.id)
    let key = hotspotIdentity(board, item).key
    if (source === 'dsh') key = 'plugin:' + normalize(item.packageName || item.pluginId || id)
    if (source === 'aihot' && !key.startsWith('article:')) key = 'aihot:' + id
    records.set(id, {
      id, item, url: item.url || '', group: createHash('sha256').update(key).digest('hex'),
      title: words(item.title), identifier: words(item.repo, item.packageName, item.pluginId, id, item.version),
      summary: words(item.summary, item.description), source: words(item.source, item.provider, boardNames[board], aliases[source])
    })
  }
  await db.query(`
    INSERT INTO desk_hot_archive
      (board_key,item_id,source_key,search_id,as_of,item,ref_url,title_terms,identifier_terms,summary_terms,source_terms,acquisition)
    SELECT $1,r->>'id',$2,r->>'group',$3,r->'item',r->>'url',r->>'title',r->>'identifier',r->>'summary',r->>'source',$5::jsonb
    FROM jsonb_array_elements($4::jsonb) r
    ON CONFLICT (board_key,item_id) DO UPDATE SET search_id=excluded.search_id,as_of=excluded.as_of,
      item=excluded.item,ref_url=excluded.ref_url,title_terms=excluded.title_terms,
      identifier_terms=excluded.identifier_terms,summary_terms=excluded.summary_terms,source_terms=excluded.source_terms,acquisition=excluded.acquisition
    WHERE desk_hot_archive.as_of < excluded.as_of OR
      (desk_hot_archive.as_of = excluded.as_of AND (desk_hot_archive.item IS DISTINCT FROM excluded.item OR
        desk_hot_archive.acquisition IS DISTINCT FROM excluded.acquisition))`,
    [board, source, asOf, JSON.stringify([...records.values()]),acquisition ? JSON.stringify(acquisition) : null])
  await pruneDiscoveryCache(db)
}

export async function pruneDiscoveryCache(db) {
  for (const boards of [['dsh-popular','dsh-discover','dsh-downloads','dsh-growth'],['hn']]) {
    await db.query("DELETE FROM desk_hot_archive WHERE board_key=ANY($1::text[]) AND as_of<now()-interval '14 days'", [boards])
    await db.query(`DELETE FROM desk_hot_archive WHERE (board_key,item_id) IN
      (SELECT board_key,item_id FROM desk_hot_archive WHERE board_key=ANY($1::text[])
       ORDER BY as_of DESC,board_key,item_id OFFSET 300)`, [boards])
  }
}

export async function backfillHotSearch(db) {
  const { rows } = await db.query(`SELECT board_key,items,as_of,acquisition FROM desk_hot_boards WHERE as_of IS NOT NULL
    AND (board_key NOT IN ('dsh-downloads','dsh-growth') OR (verified_total>0 AND verified_total=jsonb_array_length(items)))`)
  for (const row of rows) await archiveHotBoard(db, row.board_key, row.items, row.as_of, row.acquisition)
  await pruneDiscoveryCache(db)
}

export async function rememberHotExcerpt(db, teamId: string, url: string, excerpt: string) {
  if (!teamId || !excerpt?.trim()) return
  await db.query(`INSERT INTO desk_hot_search_excerpts(team_id,url_hash,url,excerpt)
    SELECT $1,md5($2),$2,$3 WHERE EXISTS (SELECT 1 FROM desk_hot_archive WHERE md5(ref_url)=md5($2) AND ref_url=$2)
    ON CONFLICT(team_id,url_hash) DO UPDATE SET excerpt=excluded.excerpt WHERE desk_hot_search_excerpts.url=excluded.url`,
    [teamId, url, excerpt.trim().slice(0, 16000)])
}

function snippet(value: string, terms: string[]) {
  const clean = value.replace(/\s+/g, ' ').trim()
  const searchable = normalize(clean)
  const positions = terms.map(term => searchable.indexOf(term)).filter(at => at >= 0)
  const start = positions.length ? Math.max(0, Math.min(...positions) - 36) : 0
  return (start ? '…' : '') + clean.slice(start, start + 160) + (clean.length > start + 160 ? '…' : '')
}

export async function searchHotspots(db, teamId: string, query) {
  const input = typeof query.q === 'string' ? query.q.normalize('NFKC').trim().replace(/\s+/gu, ' ') : ''
  if (!input || [...input].length > 150) throw httpError(400, '请输入 1 至 150 字的搜索词')
  const source = query.source ?? 'all', page = Number(query.page ?? 1)
  if (source !== 'all' && (typeof source !== 'string' || !Object.hasOwn(aliases, source))) throw httpError(400, '未知热点来源')
  if (!Number.isSafeInteger(page) || page < 1 || page > 100000) throw httpError(400, '页码无效')
  const q = input.toLowerCase()
  const phrase = equivalents.find(group => group.includes(q))
  const groups = phrase ? [phrase] : [...new Set(q.split(' '))].map(term => equivalents.find(group => group.includes(term)) || [term])
  const terms = groups.flat()
  // Every input term must match. Alternatives for that term may match in any searchable field.
  const { rows: [result] } = await db.query(`
    WITH variants AS (
      SELECT terms.group_no, value AS term
      FROM jsonb_array_elements($3::jsonb) WITH ORDINALITY terms(options,group_no)
      CROSS JOIN LATERAL jsonb_array_elements_text(terms.options)
    ), excerpts AS (
      SELECT url,excerpt FROM desk_hot_search_excerpts WHERE team_id=$1
      UNION SELECT data->'source'->>'url',data->'source'->>'excerpt' FROM desk_records
        WHERE team_id=$1 AND kind IN ('idea','material') AND data->'source'->>'type'='hot'
        AND data->'source'->>'privateDiscovery' IS DISTINCT FROM 'true' AND length(data->'source'->>'excerpt')>0
    ), ranked AS MATERIALIZED (
      SELECT a.*, e.excerpt, CASE
        WHEN a.title_terms=$2 THEN 0 WHEN $2=ANY(string_to_array(a.identifier_terms,' ')) THEN 1
        WHEN h.title THEN 2 WHEN h.identifier THEN 3 WHEN h.summary THEN 4
        WHEN h.excerpt THEN 5 WHEN h.source THEN 7 ELSE 6 END AS relevance
      FROM desk_hot_archive a LEFT JOIN excerpts e ON e.url=a.ref_url
      CROSS JOIN LATERAL (
        SELECT bool_and(t) title,bool_and(i) identifier,bool_and(s) summary,bool_and(x) excerpt,bool_and(p) source,
          bool_and(t OR i OR s OR x OR p) matches
        FROM (
          SELECT bool_or(strpos(a.title_terms,term)>0) t, bool_or(strpos(a.identifier_terms,term)>0) i,
            bool_or(strpos(a.summary_terms,term)>0) s,
            bool_or(strpos(lower(normalize(coalesce(e.excerpt,'')||' '||coalesce(a.item->>'excerpt',''),NFKC)),term)>0) x,
            bool_or(strpos(a.source_terms,term)>0) p
          FROM variants GROUP BY group_no
        ) checks
      ) h WHERE h.matches
    ), groups AS MATERIALIZED (
      SELECT a.search_id,a.source_key,max(a.as_of) AS last_seen FROM desk_hot_archive a
      JOIN (SELECT DISTINCT search_id FROM ranked) found USING(search_id)
      GROUP BY a.search_id,a.source_key
    ), total_counts AS (
      SELECT source_key,count(*) amount FROM groups GROUP BY source_key
    ), events AS (
      SELECT search_id,max(last_seen) AS last_seen,array_agg(source_key) AS sources FROM groups GROUP BY search_id
    ), hits AS (
      SELECT DISTINCT ON (r.search_id) r.*,e.last_seen FROM ranked r JOIN events e USING(search_id)
      WHERE $4='all' OR $4=ANY(e.sources)
      ORDER BY r.search_id,(r.source_key=$4) DESC,r.relevance,r.as_of DESC,r.board_key,r.item_id,coalesce(r.excerpt,'')
    ), page_rows AS (
      SELECT * FROM hits ORDER BY relevance,last_seen DESC,search_id LIMIT 10 OFFSET $5
    )
    SELECT (SELECT count(*)::int FROM hits) total,
      (SELECT jsonb_object_agg(source_key,amount) FROM total_counts) counts,
      (SELECT jsonb_agg(to_jsonb(p)||jsonb_build_object('appearances',(
        SELECT jsonb_agg(jsonb_build_object('boardKey',b.board_key,'sourceKey',b.source_key,'rank',b.item->'rank','asOf',b.as_of)
          ORDER BY b.as_of DESC,b.board_key) FROM (
          SELECT DISTINCT ON (board_key) board_key,source_key,item,as_of FROM desk_hot_archive
          WHERE search_id=p.search_id ORDER BY board_key,as_of DESC,
            CASE WHEN jsonb_typeof(item->'rank')='number' THEN (item->>'rank')::numeric END ASC NULLS LAST,item_id
        ) b
      )) ORDER BY p.relevance,p.last_seen DESC,p.search_id) FROM page_rows p) hits`,
    [teamId, q, JSON.stringify(groups), source, (page - 1) * 10])
  const items = (result.hits || []).map(hit => {
    const item = hit.item
    const excerpts = [hit.excerpt, item.excerpt].filter(Boolean)
    const excerpt = excerpts.find(text => terms.some(term => normalize(text).includes(term))) || excerpts[0] || ''
    const fields = {
      title: item.title,
      identifier: [...new Set([item.repo, item.packageName, item.pluginId, item.version, item.id].filter(Boolean))].join(' · '),
      summary: [item.summary, item.description].filter(Boolean).join(' '),
      excerpt,
      source: [boardNames[hit.board_key], item.source || item.provider].filter(Boolean).join(' · ')
    }
    const byScore = ['title', 'identifier', 'title', 'identifier', 'summary', 'excerpt', '', 'source']
    const field = byScore[hit.relevance] || Object.keys(fields).find(k => terms.some(t => normalize(fields[k]).includes(t))) || 'source'
    const text = snippet(fields[field], terms)
    const appearances = hit.appearances
    const normalized = normalize(text)
    return {
      ...item, boardKey: hit.board_key, searchId: hit.search_id, matchedField: field,
      excerpt, snippet: text, observedAt: item.observedAt || hit.as_of,
      matchedTerms: terms.filter(term => normalized.includes(term)).sort((a, b) => b.length - a.length),
      sourceKeys: [...new Set(appearances.map(entry => entry.sourceKey))], appearances
    }
  })
  return {
    items, total: result.total, page, pageSize: 10,
    sourceCounts: { aihot: 0, github: 0, dsh: 0, hn: 0, ...result.counts }
  }
}
