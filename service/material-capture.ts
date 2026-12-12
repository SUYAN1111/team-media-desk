import { createHash } from 'node:crypto'
import { failure } from './auth.ts'
import { canUseFile } from './files.ts'
import { materialKinds, materialSourceText } from '../src/material-capture.js'

function text(value: unknown, size: number) {
  return typeof value === 'string' ? value.trim().slice(0, size) : ''
}
function link(value: unknown) {
  try {
    const url = new URL(text(value, 4096))
    return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password ? url.href : ''
  } catch { return '' }
}
const digest = (parts: unknown) => createHash('sha256').update(JSON.stringify(parts)).digest('hex')

function hotspot(item: any) {
  const raw = materialSourceText(item)
  const url = link(raw.url), id = text(item.id, 600), provider = text(item.provider || item.sourceName, 120)
  if ((!url && !(id && provider)) || !text(raw.title, 1500)) throw failure(400, '热点缺少标题或来源')
  const source = {
    type: 'hot' as const, url, id, provider, sourceName: text(item.sourceName || item.source, 150),
    boardKey: text(item.boardKey, 80), originalTitle: text(raw.title, 1500),
    originalSummary: text(raw.description, 5000), excerpt: text(raw.excerpt, 16000),
    publishedAt: text(raw.publishedAt, 80), observedAt: text(item.observedAt, 80),
    reportedAt: text(item.reportedAt, 80), discoveredAt: text(item.discoveredAt, 80),
    latestAt: text(item.latestAt, 80), windowStart: text(item.windowStart, 80), windowEnd: text(item.windowEnd, 80),
    references: (Array.isArray(item.references) ? item.references : []).slice(0, 16)
      .map(ref => ({ url: link(ref?.url), title: text(ref?.title, 600), source: text(ref?.source, 150) }))
      .filter(ref => ref.url),
    image: link(item.image), packageName: text(item.packageName, 214),
    repo: text(item.repo, 220), releaseVersion: text(item.releaseVersion, 100),
    attribution: text(item.attribution?.name || item.attribution || item.sourceName || provider, 300)
  }
  const version = digest([source.originalTitle, source.originalSummary, source.excerpt, source.url,
    source.publishedAt, source.releaseVersion, source.image])
  return { ...source, version }
}

async function publishedSource(db: any, actor: any, item: any, kind: string) {
  const row = (await db.query(`
    SELECT p.id,p.artifact_id,p.artifact_version,p.actual_at,p.title,p.platform,d.attachments
    FROM desk_dashboard_posts p JOIN desk_deliveries d USING(id)
    WHERE p.team_id=$1 AND p.id=$2 AND NOT EXISTS
      (SELECT 1 FROM desk_post_monitor m WHERE m.delivery_id=p.id AND m.redacted)`,
    [actor.teamId, text(item.deliveryId, 200)])).rows[0]
  if (!row) throw failure(404, '该团队发布记录不可用')
  if (item.versionId != null && String(item.versionId) !== String(row.artifact_version)) {
    throw failure(409, '成品版本与发布记录不一致')
  }
  const fileId = text(item.fileId, 200)
  let image
  if (kind === 'image') {
    if (!fileId || !row.attachments.some((f: any) => (typeof f === 'string' ? f : f.id) === fileId) ||
        !await canUseFile(db, actor.teamId, actor.id, fileId)) throw failure(422, '请选择这次发布实际使用的团队图片')
    image = (await db.query(`SELECT id,name,mime AS type,size FROM desk_files
      WHERE team_id=$1 AND id=$2 AND state='ready' AND mime LIKE 'image/%'`, [actor.teamId, fileId])).rows[0]
    if (!image) throw failure(422, '所选附件不是可用的图片')
  }
  let reading
  if (item.evidenceKey) {
    const { checkedReviewEvidence } = await import('./creator-review.ts')
    const evidence = await checkedReviewEvidence(db, actor, {
      evidenceKey: item.evidenceKey, from: item.from, to: item.to
    }, row.id)
    reading = { from: evidence.from, to: evidence.to, source: evidence.source, metric: evidence.metric,
      metricLabel: evidence.metricLabel, observedAt: evidence.observedAt, milestoneHours: evidence.milestoneHours }
  } else if (kind !== 'image') {
    throw failure(400, '请从选中的复盘作品确认做法和依据')
  }
  return {
    source: { type: 'review' as const, deliveryId: row.id, artifactId: row.artifact_id, version: row.artifact_version,
      originalTitle: row.title, publishedAt: row.actual_at, platform: row.platform, fileId: image?.id,
      evidenceKey: text(item.evidenceKey, 150), reading },
    attachments: image ? [{ ...image, size: Number(image.size) }] : []
  }
}

function hotspotIdentity(source: ReturnType<typeof hotspot>) {
  if (!source.url) return [source.provider, source.id]
  const parsed = new URL(source.url)
  parsed.hash = ''
  for (const key of [...parsed.searchParams.keys()]) if (/^utm_/i.test(key)) parsed.searchParams.delete(key)
  return parsed.href
}

export async function prepareMaterial(db: any, actor: any, body: any) {
  const kind = body.kind, item = body.source
  if (!materialKinds.some(([key]) => key === kind) || !item || !['review','hot'].includes(item.type)) {
    throw failure(400, '请选择有效的素材类型和来源')
  }
  const title = text(body.title, 1500), content = text(body.body, 24000)
  if (!title) throw failure(400, '请填写素材名称')
  const { source, attachments } = item.type === 'review'
    ? await publishedSource(db, actor, item, kind)
    : { source: hotspot(item), attachments: [] }
  if (kind === 'image' && source.type === 'hot' && !source.image) throw failure(422, '该来源未提供可引用的图片')
  const selected = text(body.excerpt, 16000)
  if (selected && (source.type !== 'hot' || ![source.originalSummary, source.excerpt].some(v => v?.includes(selected)))) {
    throw failure(400, '原文摘录必须来自所显示的来源正文或简介')
  }
  const capture = { excerpt: selected, method: body.aiAssisted === true ? 'ai-assisted'
    : selected && content === selected ? 'excerpt' : 'member' }
  const plugin = kind === 'plugin' ? { purpose: text(body.purpose, 1600), useCase: text(body.useCase, 1600) } : undefined
  const key = source.type === 'review'
    ? [source.type, source.deliveryId, source.version, kind, source.fileId || [source.evidenceKey, content]]
    : [source.type, hotspotIdentity(source), kind, source.releaseVersion, selected,
      kind === 'image' ? source.image : '']
  return { key: digest(key), input: { title, body: content, kind }, data: { source, capture, attachments, plugin } }
}
