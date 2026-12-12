import { randomUUID } from 'node:crypto'
import { fetchHotBoard, fetchHotStory } from './hotspot-sources.ts'
import type { HotRow } from './hotspot-sources.ts'
import { selectHotTopics } from './hotspot-selection.ts'
import { httpError } from './jobs-feed.ts'
import { archiveHotBoard, searchHotspots } from './hotspot-search.ts'
import { registerBoardRefresh } from './board-refresh.ts'
import { transaction } from './jobs.ts'
import { failure } from './auth.ts'
import { mapLimited } from './hotspot-sources-common.ts'
import { acquireSource, checkedBoard, fixtureSourceResolver, visibleAcquisition } from './source-acquisition.ts'

// Only public feeds go in this shared cache. Personal translations and notes keep their existing scopes.
const periods = new Map(Object.entries({
  aihot: 30, 'aihot-news': 30, 'github-day': 120, 'github-week': 120,
  'dsh-stars': 180, 'dsh-popular': 360, 'dsh-discover': 360, hn: 30
}))
const keys = [...periods.keys()]
export const hotBoardKeys = Object.freeze([...keys])
const labels = { aihot: 'AIHOT 事件', 'aihot-news': 'AIHOT 资讯', 'github-day': 'GitHub 日榜',
  'github-week': 'GitHub 周榜', 'dsh-stars': 'DSH 周涨势', 'dsh-popular': 'DSH 近期热门',
  'dsh-discover': 'DSH 新发现', hn: 'Hacker News' }
const iso = (time: Date | string | null) => time ? new Date(time).toISOString() : null
const localDay = (time: Date) => new Date(time.getTime() + 8 * 3600000).toISOString().slice(0, 10)
const pageSize = 10
const stateColumns = 'board_key,as_of,checked_at,next_fetch,lease_until,error,notice,revision,acquisition'
const publishedBoards = `as_of IS NOT NULL AND board_key IN
  ('aihot','aihot-news','github-day','github-week','dsh-stars','dsh-popular','dsh-discover','hn')`

export function hotspotBoards(pool, options: {
  fetchBoard?: typeof fetchHotBoard, fetchStory?: typeof fetchHotStory, clock?: () => Date, refreshOnRead?: boolean, resolver?: typeof fixtureSourceResolver
} = {}) {
  const clock = options.clock || (() => new Date())
  const load = options.fetchBoard || fetchHotBoard
  const loadStory = options.fetchStory || fetchHotStory
  const stop = new AbortController()
  const background = new Map<string, Promise<void>>()
  const request: typeof fetch = (url, init = {}) => fetch(url, {
    ...init, signal: init.signal ? AbortSignal.any([stop.signal, init.signal]) : stop.signal
  })

  async function updateBoard(key: string, lease: string, guard?, recordOutcome?, actor?, onAcquisition?) {
    const renewal = setInterval(() => {
      void pool.query("UPDATE desk_hot_boards SET lease_until=now()+interval '35 minutes' WHERE board_key=$1 AND lease_id=$2 AND lease_until>clock_timestamp()",
        [key, lease]).catch(error => console.warn('热点采集续期失败', error.message))
    }, 5 * 60000)
    renewal.unref()
    try {
      const now=clock()
      const {rows:[previous]}=await pool.query('SELECT as_of FROM desk_hot_boards WHERE board_key=$1 AND lease_id=$2',[key,lease])
      const {value:snapshot,acquisition}=await acquireSource(pool,actor,'board',{key,requestedAt:now.toISOString()},{
        signal:stop.signal,store:pool,fallback:()=>load(key,request,pool,now),
        validate:async value=>{
          const checked=await checkedBoard(key,value,{signal:stop.signal,
            resolver:options.resolver ?? (options.fetchBoard && fixtureSourceResolver),provider:options.fetchBoard ? false : undefined})
          if (previous?.as_of && Date.parse(checked.asOf)<Date.parse(previous.as_of))
            throw new Error('上游返回了更早的快照，保留最近成功榜单')
          return checked
        }
      })
      const asOf = iso(snapshot.asOf)
      const rows = snapshot.items.map(item => ({ ...item, boardKey: key, fetchedVia:acquisition.via }))
      const refreshIn = snapshot.nextRefreshSeconds ?? periods.get(key)! * 60
      const db = await pool.connect()
      try {
        await db.query('BEGIN')
        await guard?.(db)
        const result = await db.query(
          `UPDATE desk_hot_boards SET
            previous_as_of=CASE WHEN (as_of AT TIME ZONE 'Asia/Shanghai')::date
              < ($3::timestamptz AT TIME ZONE 'Asia/Shanghai')::date THEN as_of ELSE previous_as_of END,
            previous_items=CASE WHEN (as_of AT TIME ZONE 'Asia/Shanghai')::date
              < ($3::timestamptz AT TIME ZONE 'Asia/Shanghai')::date THEN
                (SELECT coalesce(jsonb_agg(jsonb_build_object('id',val->'id','rank',val->'rank') ORDER BY n),'[]'::jsonb)
                 FROM jsonb_array_elements(items) WITH ORDINALITY AS entry(val,n))
              ELSE previous_items END,
            revision=revision+CASE WHEN as_of IS DISTINCT FROM $3 OR items<>$4::jsonb THEN 1 ELSE 0 END,
            as_of=$3,items=$4::jsonb,checked_at=now(),error=NULL,notice=$5,verified_total=$7,acquisition=$8::jsonb,
            next_fetch=now()+$6::int*interval '1 second'
           WHERE board_key=$1 AND lease_id=$2 AND lease_until>clock_timestamp() AND (as_of IS NULL OR as_of<=$3)`,
          [key, lease, asOf, JSON.stringify(rows), snapshot.notice || null, refreshIn, snapshot.verifiedTotal ?? null,JSON.stringify(acquisition)]
        )
        if (!result.rowCount) throw new Error('上游返回了更早的快照，保留最近成功榜单')
        await archiveHotBoard(db, key, rows, asOf, acquisition)
        await recordOutcome?.(db,'fetched',acquisition)
        await guard?.(db)
        const released=await db.query(
          'UPDATE desk_hot_boards SET lease_id=NULL,lease_until=NULL WHERE board_key=$1 AND lease_id=$2 AND lease_until>clock_timestamp()',
          [key,lease])
        if (!released.rowCount) throw failure(409,'榜单认领已过期')
        await db.query('COMMIT')
        onAcquisition?.(key,acquisition)
        return 'fetched'
      } catch (error) {
        await db.query('ROLLBACK')
        throw error
      } finally {
        db.release()
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : '暂时无法读取来源'
      const retryAfter = Number(error?.retryAfter)
      const seconds = stop.signal.aborted ? 1 : Math.max(300,
        Number.isFinite(retryAfter) ? Math.ceil(retryAfter) : 0)
      try {
        await transaction(pool,async db=>{
          await guard?.(db)
          const result=await db.query(
            `UPDATE desk_hot_boards SET error=$3,checked_at=now(),lease_id=NULL,lease_until=NULL,
             next_fetch=now()+$4::double precision*interval '1 second'
             WHERE board_key=$1 AND lease_id=$2 AND lease_until>clock_timestamp()`,
            [key,lease,reason.slice(0,240),seconds])
          if (!result.rowCount) throw failure(409,'榜单认领已过期')
          await recordOutcome?.(db,'failed')
          await guard?.(db)
        })
      } catch (writeError) {
        if (writeError?.statusCode!==409) throw writeError
        await pool.query('UPDATE desk_hot_boards SET lease_id=NULL,lease_until=NULL WHERE board_key=$1 AND lease_id=$2',[key,lease])
        await recordOutcome?.(pool,'failed')
      }
      return 'failed'
    } finally {
      clearInterval(renewal)
    }
  }

  // The lock covers edition publication only. Network requests always run outside transactions.
  async function publishEdition(guard?) {
    const now = clock(), day = localDay(now)
    const beforeMorning = (now.getUTCHours() + 8) % 24 < 9
    const yesterday = localDay(new Date(now.getTime() - 86400000))
    // Re-evaluate relative date claims even if every source is temporarily offline.
    const bucket = Math.floor(now.getTime() / 1800000) + '/'
    const needsEdition = (last, version: string | null) => version &&
      !(beforeMorning && last.edition_day === yesterday) &&
      (last.edition_day !== day || last.signature !== bucket + version)
    const { rows: [peek] } = await pool.query(
      `SELECT edition_day,signature,(SELECT string_agg(board_key||':'||revision::text,',' ORDER BY board_key)
       FROM desk_hot_boards WHERE ${publishedBoards}) AS version FROM desk_hot_edition WHERE singleton`)
    if (!needsEdition(peek, peek.version)) return
    const db = await pool.connect()
    try {
      await db.query('BEGIN')
      const { rows: [last] } = await db.query('SELECT edition_day,signature FROM desk_hot_edition WHERE singleton FOR UPDATE')
      const { rows: states } = await db.query('SELECT board_key,revision FROM desk_hot_boards WHERE ' + publishedBoards + ' ORDER BY board_key')
      const signature = states.map(row => row.board_key + ':' + row.revision).join(',')
      if (needsEdition(last, signature)) {
        await guard?.(db)
        const { rows } = await db.query('SELECT board_key,items,as_of,previous_items,previous_as_of,revision FROM desk_hot_boards WHERE ' + publishedBoards + ' ORDER BY board_key')
        const current = {}, previous = {}
        for (const row of rows) {
          current[row.board_key] = { items: row.items, asOf: iso(row.as_of) }
          if (row.previous_as_of) previous[row.board_key] = { items: row.previous_items, asOf: iso(row.previous_as_of) }
        }
        const prior = last.edition_day === day
          ? (await db.query('SELECT items,featured_count,as_of FROM desk_hot_edition WHERE singleton')).rows[0] : null
        const featured = prior?.items.slice(0, prior.featured_count) || []
        const earlierToday = prior ? [
          ...featured.map(item => ({ ...item, earlierFeaturedAt: item.earlierFeaturedAt || item.newAt || iso(prior.as_of) })),
          ...prior.items.slice(prior.featured_count).filter(item => item.earlierFeaturedAt)
        ] : []
        const edition = selectHotTopics(current, previous, now, featured, earlierToday)
        await db.query(
          'UPDATE desk_hot_edition SET edition_day=$1,signature=$2,as_of=$3,items=$4::jsonb,featured_count=$5 WHERE singleton',
          [day, bucket + rows.map(r => r.board_key + ':' + r.revision).join(','), now.toISOString(), JSON.stringify(edition.items), edition.featuredCount]
        )
        await guard?.(db)
      }
      await db.query('COMMIT')
    } catch (error) {
      await db.query('ROLLBACK')
      throw error
    } finally {
      db.release()
    }
  }

  async function refresh(requested = keys, {force=false,guard=undefined,recordOutcome=undefined,actor=undefined,onAcquisition=undefined}={}) {
    const selected=[...new Set(requested.filter(key=>periods.has(key)))]
    if (stop.signal.aborted) {
      await recordOutcome?.(pool,'failed')
      return Object.fromEntries(selected.map(key=>[key,'failed']))
    }
    const lease = randomUUID()
    const { rows } = await pool.query(
      `UPDATE desk_hot_boards SET lease_id=$2,lease_until=now()+interval '35 minutes'
       WHERE board_key=ANY($1::text[]) AND ($3 OR next_fetch<=now()) AND (lease_until IS NULL OR lease_until<=now())
       RETURNING board_key`, [selected, lease, force]
    )
    const acquired=new Set(rows.map(row=>row.board_key))
    const {rows:remaining}=await pool.query(
      'SELECT board_key,(lease_until>now()) AS busy FROM desk_hot_boards WHERE board_key=ANY($1::text[])',
      [selected.filter(key=>!acquired.has(key))])
    const outcomes=await mapLimited(rows,actor?2:rows.length,async row=>
      [row.board_key,await updateBoard(row.board_key,lease,guard,recordOutcome,actor,onAcquisition)])
    const skipped=remaining.map(row=>[row.board_key,row.busy?'busy':'not-due'])
    if (recordOutcome && skipped.length) await recordOutcome(pool,skipped[0][1])
    await publishEdition(guard)
    return Object.fromEntries([...outcomes,...skipped])
  }

  function enqueue(requested: string[]) {
    const tag = requested.join(',')
    if (stop.signal.aborted || background.has(tag)) return
    const job = refresh(requested).then(() => undefined).catch(error => console.warn('热点更新失败', error.message))
      .finally(() => background.delete(tag))
    background.set(tag, job)
  }

  function schedule(requested: string[]) {
    for (const key of new Set(requested)) enqueue([key])
  }

  async function read(key: string, page = 1, view = '', teamId = '') {
    key = ({'dsh-downloads':'dsh-popular','dsh-growth':'dsh-discover'})[key] || key
    if (key !== 'today' && !periods.has(key)) throw httpError(404, '未知热点榜单')
    if (!Number.isSafeInteger(page) || page < 1 || page > 100000) throw httpError(400, '页码无效')
    if (view && !(key === 'today' && view === 'candidates')) throw httpError(400, '榜单视图无效')
    const requested = key === 'today' ? keys : [key]
    const { rows: states } = await pool.query('SELECT ' + stateColumns + ' FROM desk_hot_boards WHERE board_key=ANY($1::text[])', [requested])
    const time = Date.now()
    const due = options.refreshOnRead !== false && states.some(r => new Date(r.next_fetch).getTime() <= time && (!r.lease_until || new Date(r.lease_until).getTime() <= time))
    if (due) schedule(requested)
    const waiting = row => !row.as_of && (!row.error || new Date(row.next_fetch).getTime() <= time)
    if (key === 'today') {
      await publishEdition()
      const candidates = view === 'candidates'
      const { rows: [edition] } = await pool.query(
        `SELECT edition_day,as_of,featured_count,jsonb_array_length(items) AS total,
          ARRAY(SELECT jsonb_array_elements(items)
            OFFSET $1::int + CASE WHEN $2 THEN featured_count ELSE 0 END
            LIMIT CASE WHEN $2 THEN 10 ELSE GREATEST(0,featured_count-$1::int) END) AS page_items
         FROM desk_hot_edition WHERE singleton`, [(page - 1) * pageSize, candidates])
      const failed = states.filter(r => r.error).map(r => labels[r.board_key])
      const running = states.some(row => row.lease_until && new Date(row.lease_until).getTime()>time)
      const checked = states.map(r => iso(r.checked_at)).filter(Boolean).sort().at(-1) || null
      return {
        items: edition.page_items, total: edition.total - (candidates ? edition.featured_count : 0),
        featuredCount: edition.featured_count, page, pageSize, boardKey: key, editionDate: edition.edition_day,
        asOf: iso(edition.as_of), checkedAt: checked, refreshing:running,
        pending: !edition.as_of && (running || options.refreshOnRead !== false && states.some(waiting)),
        error: failed.length ? failed.join('、') + ' 暂未更新，已取得的内容仍可查看。' : null
      }
    }
    const row = states.find(r => r.board_key === key)
    const { rows: [data] } = await pool.query(
      `SELECT total,as_of,previous_as_of,checked_at,error,notice,page_items,
          (SELECT jsonb_object_agg(entry->>'id',entry->'rank') FROM jsonb_array_elements(previous_items) entry
           WHERE entry ? 'rank' AND entry->>'id' IN (SELECT value->>'id' FROM unnest(page_items) AS value)) AS previous_ranks
       FROM (SELECT jsonb_array_length(items) AS total,as_of,previous_as_of,checked_at,error,notice,previous_items,
         ARRAY(SELECT jsonb_array_elements(items) OFFSET $2 LIMIT 10) AS page_items
         FROM desk_hot_boards WHERE board_key=$1) AS board`, [key, (page - 1) * pageSize]
    )
    const span = data.previous_as_of ? Date.parse(data.as_of) - Date.parse(data.previous_as_of) : 0
    const items = data.page_items.map(item => ({
      ...item, previousRank: span > 0 && span < 3 * 86400000 ? data.previous_ranks?.[item.id] ?? null : null,
      previousAsOf: iso(data.previous_as_of)
    }))
    const asOf = iso(data.as_of)
    const refreshing = due || Boolean(row.lease_until && new Date(row.lease_until).getTime() > time)
    return { items, total: data.total, page, pageSize, boardKey: key, asOf,
      checkedAt: iso(data.checked_at), nextCheckAt: iso(row.next_fetch), error: data.error, notice: data.notice,
      ...(row.acquisition && {acquisition:visibleAcquisition(row.acquisition,teamId)}),
      refreshing, pending: !asOf && refreshing }
  }

  const stories = new Map<string, { at: number, result: Promise<{ items: HotRow[] }> }>()
  async function story(id: string) {
    if (!/^[a-z\d_-]{1,100}$/i.test(id)) throw httpError(400, '无效事件编号')
    const now = Date.now()
    let entry = stories.get(id)
    if (!entry || now - entry.at > 600000) {
      if (stories.size >= 200) stories.delete(stories.keys().next().value)
      const result = loadStory(id, request)
      entry = { at: now, result }
      stories.set(id, entry)
      result.catch(() => { if (stories.get(id) === entry) stories.delete(id) })
    }
    try {
      const result = await entry.result
      const { rows: [news] } = await pool.query("SELECT items FROM desk_hot_boards WHERE board_key='aihot-news'")
      const originals = news.items.filter(item => item.publishedAt)
      return { ...result, items: result.items.map(item => {
        const linked = originals.filter(record => record.url === item.url)
        const same = linked.find(record => record.id === item.id)
        let publishedAt = item.publishedAt || same?.publishedAt || null
        if (!publishedAt && linked.length && item.url) {
          const url = new URL(item.url)
          const specific = url.pathname !== '/' &&
            !(url.hostname === 'github.com' && url.pathname.split('/').filter(Boolean).length <= 2)
          const dates = new Set(linked.map(record => record.publishedAt))
          if (specific && dates.size === 1) publishedAt = linked[0].publishedAt
        }
        return { ...item, publishedAt }
      }) }
    } catch {
      throw httpError(503, '暂时无法读取该事件的报道')
    }
  }
  async function close() {
    stop.abort()
    await Promise.allSettled([...background.values(), ...Array.from(stories.values(), s => s.result)])
  }
  return { refresh, read, story, close, scheduleRefresh: () => schedule(keys) }
}

export function registerHotBoards(app, pool, refreshOnRead = false, options = {}) {
  const boards = hotspotBoards(pool, {...options,refreshOnRead})
  const base = '/v1/teams/:teamId/hotspots'
  app.get(base + '/search', req => searchHotspots(pool, req.actor.teamId, req.query))
  app.get(base + '/boards/:key', req => boards.read(req.params.key, Number(req.query.page ?? 1), req.query.view || '',req.actor.teamId))
  app.get(base + '/stories/:id', req => boards.story(req.params.id))
  registerBoardRefresh(app,pool,boards,hotBoardKeys)
  app.addHook('onClose', () => boards.close())
  return boards
}
