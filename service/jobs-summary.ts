import { getReport, periodKey } from './jobs-metrics.ts'
import { getFeedSettings } from './jobs.ts'

function startOfPeriod(date, period) {
  const d = new Date(date + 'T00:00:00Z')
  if (period === 'year') d.setUTCMonth(0, 1)
  if (period === 'quarter') d.setUTCMonth(Math.floor(d.getUTCMonth() / 3) * 3, 1)
  if (period === 'month') d.setUTCDate(1)
  if (period === 'week') d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7))
  return d.toISOString().slice(0, 10)
}

function publishedVersions(deliveries) {
  const refs = new Map()
  for (const {artifactId: id,artifactVersion: version} of deliveries) {
    refs.set(JSON.stringify([id,version]), {id,version})
    if (refs.size === 12) break
  }
  return [...refs.values()]
}
export async function reportSummary(pool, actor, body) {
  const period = body.period || 'week'
  const { timeZone } = await getFeedSettings(pool, actor.teamId)
  const today = new Intl.DateTimeFormat('sv-SE', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    timeZone
  }).format(new Date())
  const start = new Date(startOfPeriod(today, period) + 'T00:00:00Z')
  start.setUTCDate(start.getUTCDate() - 1)
  const end = start.toISOString().slice(0, 10)
  const to = body.to || (body.from ? today : end),
    from = body.from || startOfPeriod(to, period)
  const data = await getReport(pool, actor.teamId, { ...body, period, from, to })
  const sent = data.deliveries.filter((r) => r.status === 'sent')
  const artifacts = [...new Set(sent.map((r) => r.artifactId))]
  const facts = [
    {
      text:
        from + ' 至 ' + to + '，确认发布 ' + sent.length + ' 次，涉及 ' + artifacts.length + ' 件成品。',
      artifactIds: artifacts.slice(0, 12), versions: publishedVersions(sent)
    }
  ]
  for (const platform of ['x', 'telegram']) {
    const platformRows = sent.filter((r) => r.platform === platform)
    if (platformRows.length)
      facts.push({
        text: platform + ' 收到 ' + platformRows.length + ' 次成功回执。',
        artifactIds: [...new Set(platformRows.map((r) => r.artifactId))].slice(0, 12), versions: publishedVersions(platformRows)
      })
  }
  const missing = data.observations.filter((r) => r.value === null).length
  facts.push({
    text: '本期有 ' + missing + ' 项指标未取得，另有 ' + data.gaps.length + ' 个观察节点存在缺数或暂停。',
    artifactIds: [], versions: []
  })
  for (const row of data.history.slice(-10)) {
    const item = data.tracked.find((d) => d.id === row.deliveryId)
    facts.push({
      text: row.day + ' 的 ' + row.metric + ' 为 ' + row.value + '，来源为平台完整小时统计。',
      artifactIds: item ? [item.artifactId] : [], versions: item ? publishedVersions([item]) : []
    })
  }
  for (const row of data.periods) {
    const keys = Object.keys(row.changes).filter((k) => !k.startsWith('x.analytics.hourly.'))
    for (const key of keys)
      facts.push({
        text: row.period + '，' + key + ' 有完整两端读数的部分净变化 ' + row.changes[key] + '。',
        artifactIds: [], versions: []
      })
  }
  return {
    mode: 'computed',
    cutoff: data.cutoff,
    period,
    periodLabel: periodKey(to, period),
    from,
    to,
    timeZone,
    missing,
    facts,
    notice: null
  }
}
