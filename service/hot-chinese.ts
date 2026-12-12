import { setTimeout as pause } from 'node:timers/promises'
import { createHash, randomUUID } from 'node:crypto'
import { modelTask } from './personal-model.ts'
import { activeCardVersion, runTask } from './task-runner.ts'
import { failure } from './auth.ts'
import { materialKinds } from '../src/material-capture.js'

function clip(value: any, max: number) {
  return typeof value === 'string' ? value.trim().slice(0, max) : ''
}
function checkedResult(kind: string, source: any, output: any) {
  if (kind === 'sentence') {
    const sentence = typeof output?.sentence === 'string' ? output.sentence.trim() : ''
    if (sentence && [...sentence].length <= 40) return sentence
  } else if (kind === 'translation') {
    const title = clip(output?.title, 1600)
    const description = source.description ? clip(output?.description, 7000) : ''
    const excerpt = source.excerpt ? clip(output?.excerpt, 24000) : ''
    if (title && (!source.description || description) && (!source.excerpt || excerpt)) return { title, description, excerpt }
  } else {
    const body = clip(output?.body, 6000)
    if (body) return { body, purpose: clip(output?.purpose, 1600), useCase: clip(output?.useCase, 1600) }
  }
  return null
}

const versionedDigest = (digest, version) => createHash('sha256').update(digest + ':' + version).digest('hex')
export function sourceVersion(item: any, material = false) {
  const source = {
    url: clip(item?.url, 4000),
    title: clip(item?.title, 1500),
    description: clip(item?.description || item?.summary, 5000),
    excerpt: clip(item?.excerpt, 16000),
    publishedAt: clip(item?.publishedAt, 80),
    ...(material ? { releaseVersion: clip(item?.releaseVersion, 100) } : {})
  }
  if (!source.title || !/^https?:\/\//i.test(source.url)) throw failure(400, '需要有标题和公开网址的来源')
  return { source, digest: createHash('sha256').update(JSON.stringify(source)).digest('hex') }
}

export async function cachedHotChinese(pool, actor, item) {
  if (!item.url || !item.title) return {}
  const version = await activeCardVersion(pool, actor, 'T13')
  const { rows } = await pool.query(
    "SELECT kind,result FROM desk_hot_chinese WHERE team_id=$1 AND digest=$2 AND kind IN ('translation','sentence')",
    [actor.teamId, versionedDigest(sourceVersion(item).digest, version)]
  )
  return Object.fromEntries(rows.map(row => [row.kind, row.result]))
}

export function registerHotChinese(app: any, pool: any) {
  const endpoint = '/v1/teams/:teamId/hotspots/chinese'
  const notes = '/v1/teams/:teamId/hotspots/note'
  const noteKey = (req: any, url: any) => {
    if (typeof url !== 'string' || !/^https?:\/\//i.test(url) || url.length > 4000)
      throw failure(400, '来源网址无效')
    return [req.actor.teamId, req.actor.id, createHash('sha256').update(url).digest('hex')]
  }
  app.get(notes, async (req: any) => ({
    body:
      (
        await pool.query(
          'SELECT body FROM desk_hot_notes WHERE team_id=$1 AND owner_id=$2 AND url_digest=$3',
          noteKey(req, req.query.url)
        )
      ).rows[0]?.body || ''
  }))
  app.put(notes, async (req: any) => {
    const key = noteKey(req, req.body?.url),
      body = req.body?.body
    if (typeof body !== 'string' || body.length > 6000) throw failure(400, '私人笔记最多 6000 字')
    await pool.query(
      'INSERT INTO desk_hot_notes(team_id,owner_id,url_digest,body) VALUES ($1,$2,$3,$4) ON CONFLICT(team_id,owner_id,url_digest) DO UPDATE SET body=excluded.body',
      [...key, body]
    )
    return { body }
  })
  app.post(endpoint + '/cache', async (req: any) => {
    if (!Array.isArray(req.body?.items) || req.body.items.length > 150) throw failure(400, '热点列表无效')
    const version = await activeCardVersion(pool, req.actor, 'T13')
    const keys = req.body.items
      .filter((v: any) => v?.title && /^https?:\/\//i.test(v?.url))
      .map((item: any) => ({ id: item.id, digest: versionedDigest(sourceVersion(item).digest, version) }))
    const rows = (
      await pool.query(
          "SELECT digest,kind,result FROM desk_hot_chinese WHERE team_id=$1 AND digest=ANY($2::text[]) AND kind IN ('sentence','translation')",
        [req.actor.teamId, keys.map((k: any) => k.digest)]
      )
    ).rows
    return {
      items: keys.map((k: any) => ({
        ...k,
        ...Object.fromEntries(
          rows.filter((r: any) => r.digest === k.digest).map((r: any) => [r.kind, r.result])
        )
      }))
    }
  })
  app.post(endpoint, async (req: any) => {
    const kind = req.body?.kind
    const material = materialKinds.find(([id]) => kind === 'material-' + id)
    if (!material && !['sentence', 'translation'].includes(kind)) throw failure(400, '未知中文处理方式')
    const version = await activeCardVersion(pool, req.actor, 'T13')
    const { source, digest: baseDigest } = sourceVersion(req.body.item, Boolean(material)),
      digest = versionedDigest(baseDigest, version),
      args = [req.actor.teamId, digest, kind]
    const get = async (key = args) =>
      (
        await pool.query(
          'SELECT result FROM desk_hot_chinese WHERE team_id=$1 AND digest=$2 AND kind=$3',
          key
        )
      ).rows[0]?.result
    if (material && !source.description && !source.excerpt) throw failure(422, '目前只有标题，可直接保存或先读取原文摘录')
    const before = await get()
    if (before) return { digest, result: before }
    const lease = randomUUID(),
      deadline = Date.now() + 110000
    while (true) {
      const won = await pool.query(
        `INSERT INTO desk_hot_processing(team_id,digest,kind,lease,until_at) VALUES ($1,$2,$3,$4,now()+interval '2 minutes')
        ON CONFLICT(team_id,digest,kind) DO UPDATE SET lease=excluded.lease,until_at=excluded.until_at
        WHERE desk_hot_processing.until_at<now() RETURNING lease`,
        [...args, lease]
      )
      if (won.rowCount) break
      const cached = await get()
      if (cached) return { digest, result: cached }
      if (Date.now() >= deadline) throw failure(409, '同一来源正在处理，请稍后再看')
      await pause(700)
    }
    try {
      const ready = await get()
      if (ready) return { digest, result: ready }
      const stage = material ? 'material' : kind === 'translation' ? 'translate' : 'sentence'
      const signal = modelTask.getStore()?.signal ?? AbortSignal.timeout(110000)
      const { value: result, run } = await runTask(pool, req.actor, 'T13', stage, {
        evidence: ['title', 'description', 'excerpt'].map((field, index) => ({
          id: 'E' + (index + 1), label: field, text: source[field],
          source: { kind: 'hotspot', id: baseDigest, field }
        })),
        payload: { source, ...(material && { material: material[1] }) },
        signal: AbortSignal.any([signal, AbortSignal.timeout(Math.max(1, deadline - Date.now()))]),
        validate(output) {
          const value = checkedResult(kind, source, output)
          return { ok: value !== null, value }
        }
      })
      const actualDigest = versionedDigest(baseDigest, run.cardVersion)
      const actual = [req.actor.teamId, actualDigest, kind]
      await pool.query(
        'INSERT INTO desk_hot_chinese(team_id,digest,kind,result,owner_id) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING',
        [...actual, JSON.stringify(result), req.actor.id]
      )
      return { digest: actualDigest, result: await get(actual) }
    } finally {
      await pool.query(
        'DELETE FROM desk_hot_processing WHERE team_id=$1 AND digest=$2 AND kind=$3 AND lease=$4',
        [...args, lease]
      )
    }
  })
}
