import { httpError } from './jobs-feed.ts'
import { getFeedSettings, transaction } from './jobs.ts'
import { credentials } from './worker.ts'
import { reserveXSample } from './monitoring.ts'

export function completeHourTotals(points, start, end) {
  const times = new Map()
  for (const point of points || []) {
    const time = Date.parse(point.timestamp)
    if (time < +start || time >= +end) continue
    if (!Number.isFinite(time) || times.has(time) || (time - +start) % 3600000)
      throw httpError(422, '平台返回的分桶未能对齐此日')
    times.set(time, point.metrics)
  }
  const wanted = ['impressions', 'likes', 'replies', 'retweets', 'bookmarks', 'media_views']
  const hours = (+end - +start) / 3600000
  if (!Number.isInteger(hours) || times.size !== hours)
    throw httpError(422, '平台没有返回完整自然日的小时明细')
  const totals = {}
  for (const name of wanted) {
    const values = [...times.values()].map((m) => m?.[name])
    if (values.every(Number.isSafeInteger)) totals[name] = values.reduce((a, b) => a + b, 0)
  }
  if (!Object.keys(totals).length) throw httpError(422, '没有完整的受权指标')
  return totals
}
export async function importHistory(pool, actor, deliveryId, day, request = fetch) {
  if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day))
    throw httpError(400, '请选择需补查的日期')
  const { timeZone } = await getFeedSettings(pool, actor.teamId)
  const {
    rows: [d]
  } = await pool.query(
    `SELECT d.connection_id,d.receipt,d.actual_at,
    ($4::date::timestamp AT TIME ZONE $5) AS start,(($4::date+1)::timestamp AT TIME ZONE $5) AS finish
    FROM desk_deliveries d JOIN desk_connections c ON c.id=d.connection_id
    WHERE d.team_id=$1 AND d.owner_id=$2 AND d.id=$3 AND d.status='sent' AND c.platform='x' AND c.active`,
    [actor.teamId, actor.id, deliveryId, day, timeZone]
  )
  if (!d) throw httpError(404, '需要本人已发布的 X 帖子')
  if (+new Date(d.finish) <= +new Date(d.actual_at)) throw httpError(400, '目标日期在帖子发布之前')
  if (+new Date(d.finish) > Date.now()) throw httpError(400, '所选自然日尚未结束')
  const token = await credentials(pool, d.connection_id),
    id = String(d.receipt.ids[0])
  const url = new URL('https://api.x.com/2/tweets/analytics')
  const start = new Date(d.start),
    end = new Date(d.finish)
  url.search = new URLSearchParams({
    ids: id,
    start_time: start.toISOString(),
    end_time: end.toISOString(),
    granularity: 'hourly',
    'analytics.fields': 'id,timestamped_metrics,impressions,likes,replies,retweets,bookmarks,media_views'
  }).toString()
  await reserveXSample(pool, actor.teamId)
  const res = await request(url, {
    headers: { Authorization: 'Bearer ' + token.access_token },
    signal: AbortSignal.timeout(30000)
  })
  if (!res.ok) throw httpError(502, 'X 未提供历史统计，HTTP ' + res.status)
  const payload = await res.json(),
    found = payload?.data?.find((row) => String(row.id) === id)
  const totals = completeHourTotals(found?.timestamped_metrics, start, end)
  await transaction(pool, async (db) => {
    const { rows } = await db.query(
      'SELECT 1 FROM team_members m JOIN desk_connections c ON c.team_id=m.team_id AND c.owner_id=m.user_id WHERE m.team_id=$1 AND m.user_id=$2 AND m.active AND c.id=$3 AND c.active FOR SHARE',
      [actor.teamId, actor.id, d.connection_id]
    )
    if (!rows.length) throw httpError(403, '授权已撤回')
    for (const [metric, value] of Object.entries(totals)) {
      await db.query(
        `INSERT INTO desk_history_days(delivery_id,day,timezone,metric,value,source)
        VALUES($1,$2,$3,$4,$5,'x.analytics.hourly') ON CONFLICT(delivery_id,day,timezone,metric,source)
        DO UPDATE SET value=excluded.value,fetched_at=now()`,
        [deliveryId, day, timeZone, metric, value]
      )
    }
  })
  return { day, timeZone, totals, source: 'x.analytics.hourly' }
}
