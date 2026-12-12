import { httpError } from './jobs-feed.ts'
export { collectReadings, withTelegramReader } from './official-collector.ts'
import { viewDelivery, getFeedSettings } from './jobs.ts'
import { checkpointCoverage } from './dashboard-readings.ts'

const dayPattern = /^\d{4}-\d{2}-\d{2}$/
export async function saveManualReading(db, actor, body, source = 'manual') {
  const { deliveryId, metric, value, observedAt } = body || {}
  const at = new Date(observedAt)
  if (
    typeof metric !== 'string' ||
    !metric.trim() ||
    metric.length > 80 ||
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < 0 ||
    typeof observedAt !== 'string' ||
    !/(Z|[+-]\d\d:\d\d)$/i.test(observedAt) ||
    !Number.isFinite(at.getTime()) ||
    at.getTime() > Date.now() + 60_000
  )
    throw httpError(400, '请提供实际读数时间、指标及非负整数')
  const { rowCount } = await db.query(
    `INSERT INTO desk_observations(delivery_id,metric,boundary,observed_at,value,source)
    SELECT id,$4,$5,$5,$6,$7 FROM desk_deliveries WHERE team_id=$1 AND owner_id=$2 AND id=$3 AND status='sent' AND actual_at<=$5::timestamptz
    ON CONFLICT(delivery_id,metric,boundary,source) DO UPDATE SET value=excluded.value`,
    [actor.teamId, actor.id, deliveryId, metric.trim(), at, value, source]
  )
  if (!rowCount) throw httpError(422, '未找到本人成功投递，或读数早于发布时间')
  return { saved: true }
}

export function withChanges(rows) {
  const last = new Map()
  return rows.map((row) => {
    const value = row.value === null ? null : Number(row.value)
    const key = JSON.stringify([row.deliveryId, row.metric, row.source])
    const prev = last.get(key)
    if (value !== null) last.set(key, { ...row, value })
    const intervalChange = value !== null && prev ? value - prev.value : null
    const boundaryAligned =
      !!prev &&
      !!row.adjacentDay &&
      prev.day === row.adjacentDay &&
      +new Date(prev.observedAt) === +new Date(prev.boundary) &&
      +new Date(row.observedAt) === +new Date(row.boundary) &&
      row.midnight === true &&
      prev.midnight === true
    return {
      ...row,
      value,
      previousObservedAt: value !== null ? prev?.observedAt ?? null : null,
      previousDay: value !== null ? prev?.day ?? null : null,
      intervalChange,
      delta: boundaryAligned ? intervalChange : null,
      deltaDay: boundaryAligned ? prev.day : null
    }
  })
}
export function periodKey(day, period) {
  if (period === 'year') return day.slice(0, 4)
  if (period === 'quarter') return day.slice(0, 4) + '-Q' + Math.ceil(Number(day.slice(5, 7)) / 3)
  if (period === 'month') return day.slice(0, 7)
  if (period === 'week') {
    const d = new Date(day + 'T00:00:00Z')
    d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7))
    return d.toISOString().slice(0, 10)
  }
  return day
}
export function coverageGaps(deliveries, observations, dateOf, from, to) {
  const gaps = new Map()
  const inRange = (day) => (!from || day >= from) && (!to || day <= to)
  for (const row of observations) {
    if (row.source !== row.platform || row.value !== null || !inRange(row.day)) continue
    const key = row.deliveryId + ' ' + new Date(row.boundary).toISOString()
    const gap = gaps.get(key) || { deliveryId: row.deliveryId, from: row.day, to: row.day,
      observedAt: row.observedAt, milestoneHours: row.milestoneHours, reason: row.detail || '平台未返回该指标', metrics: [] }
    gap.metrics.push(row.metric)
    gaps.set(key, gap)
  }
  for (const post of deliveries) {
    if (!post.next_at || +new Date(post.next_at) > Date.now() || !['error','permission','rate_limited','budget'].includes(post.monitor_status)) continue
    const day = dateOf(post.next_at)
    if (!inRange(day)) continue
    const key = post.id + ' ' + new Date(post.next_at).toISOString()
    if (!gaps.has(key)) gaps.set(key, {deliveryId: post.id, from: day, to: day,
      milestoneHours: post.milestone_hours, status: post.monitor_status, reason: post.last_error, metrics: []})
  }
  return [...gaps.values()]
}

export async function observationSeries(db, teamId, zone, {authorId=null,platform=null,deliveryId=null,from=null,to=null} = {}) {
  const {rows} = await db.query(
    `WITH scoped AS (
      SELECT d.id,d.owner_id,c.platform FROM desk_deliveries d JOIN desk_connections c ON c.id=d.connection_id
      WHERE d.team_id=$1 AND ($2::text IS NULL OR d.owner_id=$2) AND ($3::text IS NULL OR c.platform=$3)
        AND ($5::text IS NULL OR d.id=$5) AND NOT EXISTS(
          SELECT 1 FROM desk_post_monitor m WHERE m.delivery_id=d.id AND m.redacted)
    ), points AS (
      SELECT d.id,d.owner_id,d.platform,o.metric,o.source,o.value,o.detail,o.observed_at,o.boundary,
        o.milestone_hours,o.collector_revision,false AS seed
      FROM scoped d JOIN desk_observations o ON o.delivery_id=d.id
      WHERE ($6::date IS NULL OR o.observed_at >= ($6::date::timestamp AT TIME ZONE $4))
        AND ($7::date IS NULL OR o.observed_at <= (($7::date+1)::timestamp AT TIME ZONE $4))
    ), firsts AS (
      SELECT id,owner_id,platform,metric,source,min(observed_at) AS at FROM points GROUP BY id,owner_id,platform,metric,source
    ), series AS (
      SELECT * FROM points UNION ALL
      SELECT f.id,f.owner_id,f.platform,f.metric,f.source,b.value,NULL,b.observed_at,b.boundary,NULL,NULL,true
      FROM firsts f CROSS JOIN LATERAL (
        (SELECT value,observed_at,boundary FROM desk_observations o WHERE o.delivery_id=f.id AND o.metric=f.metric
          AND o.source=f.source AND o.value IS NOT NULL AND o.observed_at<f.at ORDER BY observed_at DESC LIMIT 1)
        UNION ALL (SELECT value,observed_at,boundary FROM desk_observation_baseline o WHERE o.delivery_id=f.id
          AND o.metric=f.metric AND o.source=f.source AND o.value IS NOT NULL AND o.observed_at<f.at)
        ORDER BY observed_at DESC LIMIT 1
      ) b
    )
    SELECT o.id AS "deliveryId",o.owner_id AS "authorId",o.platform,o.metric,o.source,o.value,o.detail,o.seed,
      o.observed_at AS "observedAt",o.boundary,o.milestone_hours AS "milestoneHours",
      o.collector_revision AS "collectorRevision",s.configured_by AS "collectorConfiguredBy",
      (o.observed_at AT TIME ZONE $4)::date::text AS day,
      ((o.observed_at AT TIME ZONE $4)::date - 1)::text AS "adjacentDay",
      (o.observed_at AT TIME ZONE $4)::time='00:00:00'::time AS midnight
    FROM series o LEFT JOIN desk_collector_sources s ON s.team_id=$1 AND s.platform=o.platform AND s.revision=o.collector_revision
    ORDER BY o.observed_at,o.boundary,o.metric,o.source`, [teamId,authorId || null,platform || null,zone,deliveryId || null,from,to])
  return withChanges(rows).filter(row=>!row.seed)
}
function comparableMetrics(posts, observations, dayOf) {
  const deliveries = new Map(posts.filter((d) => d.status === 'sent').map((d) => [d.id, d]))
  const groups = new Map()
  for (const row of observations) {
    const post = deliveries.get(row.deliveryId)
    if (!post || row.value === null) continue
    const age = (Date.parse(row.day) - Date.parse(dayOf(post.actual_at))) / 86400000
    if (age < 0) continue
    const key = JSON.stringify([post.owner_id, post.platform, row.metric, row.source, age])
    const group = groups.get(key) || {
      authorId: post.owner_id,
      platform: post.platform,
      metric: row.metric,
      source: row.source,
      ageDays: age,
      posts: new Map()
    }
    group.posts.set(post.id, { value: row.value, artifactId: post.artifact_id })
    groups.set(key, group)
  }
  return [...groups.values()].map(({ posts, ...group }) => {
    const sorted = [...posts.values()].sort((a, b) => a.value - b.value)
    const mid = Math.floor(sorted.length / 2)
    const median =
      sorted.length % 2 ? sorted[mid].value : (sorted[mid].value + sorted[mid - 1].value) / 2
    return {
      ...group,
      sample: sorted.length,
      median,
      artifactIds: [...new Set(sorted.map((p) => p.artifactId))]
    }
  })
}

export async function getReport(db, teamId, query = {}) {
  const reviewPage = query.view === 'review'
  const {
    authorId = null,
    platform = null,
    from = null,
    to = null,
    deliveryId = null,
    period = 'day'
  } = query as Record<string, string>
  if (!['day', 'week', 'month', 'quarter', 'year'].includes(period)) throw httpError(400, '无效统计周期')
  if ((from && !dayPattern.test(from)) || (to && !dayPattern.test(to)) || (from && to && from > to))
    throw httpError(400, '日期范围无效')
  const args = [teamId, authorId || null, platform || null]
  const { timeZone } = await getFeedSettings(db, teamId)
  const deliveries = (
    await db.query(
      `SELECT d.*,c.platform,c.target_id,c.label,
      s.status AS monitor_status,s.milestone_hours,s.next_at,s.last_error
    FROM desk_deliveries d JOIN desk_connections c ON c.id=d.connection_id
    LEFT JOIN desk_monitor_schedule s ON s.delivery_id=d.id
    WHERE d.team_id=$1 AND ($2::text IS NULL OR d.owner_id=$2) AND ($3::text IS NULL OR c.platform=$3) AND ($4::text IS NULL OR d.id=$4)
      AND (NOT $8 OR ( ($5::date IS NULL OR coalesce(d.actual_at,d.scheduled_at)>=($5::date::timestamp AT TIME ZONE $7))
        AND ($6::date IS NULL OR coalesce(d.actual_at,d.scheduled_at)<(($6::date+1)::timestamp AT TIME ZONE $7)) ))
    ORDER BY d.scheduled_at DESC`,
      [...args, deliveryId || null, from,to,timeZone,reviewPage]
    )
  ).rows
  const inRange = (day) => (!from || day >= from) && (!to || day <= to)
  const all = await observationSeries(db, teamId, timeZone, {authorId,platform,deliveryId,from,to})
  const teamDate = new Intl.DateTimeFormat('sv-SE', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    })
  const dateOf = (date) => teamDate.format(new Date(date))
  const days = new Map()
  const byDay = (day) => {
    if (!days.has(day)) days.set(day, { day, published: 0, missing: 0, intervals: 0, changes: {} })
    return days.get(day)
  }
  for (const d of deliveries) {
    if (d.status === 'sent' && d.actual_at && inRange(dateOf(d.actual_at)))
      byDay(dateOf(d.actual_at)).published++
  }
  for (const row of all) {
    if (inRange(row.day)) {
      const daily = byDay(row.day)
      if (row.value === null) daily.missing++
      if (row.intervalChange !== null && row.delta === null) daily.intervals++
    }
    if (row.deltaDay && row.delta !== null && inRange(row.deltaDay)) {
      const daily = byDay(row.deltaDay),
        name = row.platform + '.' + row.metric + '.' + row.source
      daily.changes[name] = (daily.changes[name] || 0) + row.delta
    }
  }
  const { rows: history } = await db.query(
    `SELECT h.delivery_id AS "deliveryId",h.day::text AS day,h.metric,h.value,h.source,h.fetched_at AS "fetchedAt"
    FROM desk_history_days h JOIN desk_deliveries d ON d.id=h.delivery_id JOIN desk_connections c ON c.id=d.connection_id
    WHERE d.team_id=$1 AND ($2::text IS NULL OR d.owner_id=$2) AND ($3::text IS NULL OR c.platform=$3) AND h.timezone=$4
    AND NOT EXISTS(SELECT 1 FROM desk_post_monitor m WHERE m.delivery_id=d.id AND m.redacted)
    AND ($5::text IS NULL OR d.id=$5) AND ($6::date IS NULL OR h.day>=$6) AND ($7::date IS NULL OR h.day<=$7)
    ORDER BY h.day`,
    [...args, timeZone, deliveryId || null, from, to]
  )
  // Platform interval counts keep their original names and units. They are not added to snapshot deltas.
  for (const row of history) {
    const changes = byDay(row.day).changes,
      metric = row.source + '.' + row.metric
    changes[metric] = (changes[metric] || 0) + Number(row.value)
  }
  const items = [...days.values()].sort((a, b) => a.day.localeCompare(b.day))
  const groups = new Map()
  for (const day of items) {
    const key = periodKey(day.day, period)
    const group = groups.get(key) || { period: key, published: 0, missing: 0, intervals: 0, changes: {} }
    group.published += day.published
    group.missing += day.missing
    group.intervals += day.intervals
    for (const [name, n] of Object.entries(day.changes))
      group.changes[name] = (group.changes[name] || 0) + Number(n)
    groups.set(key, group)
  }
  // Scope a cohort at its original idea's publication date and attribution; derived work can be later.
  const {
    rows: [funnel]
  } = await db.query(
    `WITH cohort AS (
    SELECT id FROM desk_records WHERE team_id=$1 AND kind='idea' AND NOT(data ? 'origin') AND ($2::text IS NULL OR author_id=$2)
      AND ($3::date IS NULL OR (first_published_at AT TIME ZONE $5)::date >= $3)
      AND ($4::date IS NULL OR (first_published_at AT TIME ZONE $5)::date <= $4))
    SELECT count(*)::int AS ideas,
      count(*) FILTER (WHERE EXISTS(SELECT 1 FROM desk_records r WHERE r.team_id=$1 AND r.data->>'rootIdeaId'=c.id AND r.kind IN('draft','artifact')))::int AS used,
      count(*) FILTER (WHERE EXISTS(SELECT 1 FROM desk_records r WHERE r.team_id=$1 AND r.data->>'rootIdeaId'=c.id AND r.kind='artifact'))::int AS completed,
      count(*) FILTER (WHERE EXISTS(SELECT 1 FROM desk_records r JOIN desk_deliveries d ON d.team_id=r.team_id AND d.artifact_id=r.id
        JOIN desk_connections k ON k.id=d.connection_id WHERE r.team_id=$1 AND r.data->>'rootIdeaId'=c.id AND r.kind='artifact' AND d.status='sent'
        AND ($6::text IS NULL OR k.platform=$6) AND ($7::text IS NULL OR d.id=$7)))::int AS published FROM cohort c`,
    [teamId, authorId || null, from, to, timeZone, platform || null, deliveryId || null]
  )
  return {
    timeZone,
    coverage: await checkpointCoverage(db,{team:teamId,owner:authorId||'',platform:platform||'',from,to,deliveryId:deliveryId||null}),
    items,
    periods: [...groups.values()],
    funnel,
    history,
    gaps: coverageGaps(deliveries, all, dateOf, from, to),
    comparisons: reviewPage ? [] : comparableMetrics(
      deliveries,
      all.filter((row) => inRange(row.day)),
      dateOf
    ),
    tracked: reviewPage ? [] : deliveries.filter((d) => d.status === 'sent').map(viewDelivery),
    deliveries: deliveries
      .filter((d) => inRange(dateOf(d.actual_at || d.scheduled_at)))
      .map(viewDelivery),
    observations: reviewPage ? [] : all.filter((o) => inRange(o.day)),
    cutoff: new Date().toISOString()
  }
}

export async function telegramGraph() {
  throw httpError(410, '请在数据台查看按天采集的 Telegram 浏览与转发')
}
