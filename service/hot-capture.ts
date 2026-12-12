import { randomUUID } from 'node:crypto'
import { materialUrl } from '../src/material-library.js'
import { tiers } from '../src/capability-rules.js'
import { failure } from './auth.ts'
import { createIdea, existingHotIdea, find, ideaActivityOrigin, storedWrite, toRecord, transaction } from './core.ts'
import { cachedHotChinese } from './hot-chinese.ts'
import { hotDirectionTopics } from './hot-directions.ts'
import { insertHotNote, noteBody } from './hot-idea-notes.ts'
import { startOperation } from './operations.ts'
import { modelTask, personalModel } from './personal-model.ts'
import { readSource } from './source-reader.ts'
import { runTask } from './task-runner.ts'
import { githubToken } from './team-settings.ts'
import { visibleAcquisition } from './source-acquisition.ts'

const prefix = '/v1/teams/:teamId'
const clip = (value, max) => typeof value === 'string' ? value.trim().slice(0, max) : ''
export function canonicalHotUrl(value: unknown) {
  const href = materialUrl(value)
  if (!href) return ''
  const url = new URL(href)
  url.hash = ''
  return url.href
}

function refOf(input) {
  const provider = clip(input?.provider, 220), id = clip(String(input?.id ?? ''), 500)
  const url = canonicalHotUrl(clip(input?.url, 4096))
  if (!(provider && id) && !url) throw failure(400, '需要有效的热点来源')
  return { provider, id, url }
}
export function hotSourceKey(input) {
  return input.provider && input.id ? input.provider + ':' + input.id : canonicalHotUrl(input.url)
}

export async function findHotItem(db, actor, input) {
  const ref = refOf(input)
  const { rows: [result] } = await db.query(
    "WITH available AS (" +
    "SELECT x.item,0 source_order,e.as_of observed,'today' AS board,false AS personal FROM desk_hot_edition e CROSS JOIN LATERAL jsonb_array_elements(e.items) x(item) " +
    "UNION ALL SELECT x.item,1,b.as_of,b.board_key,false FROM desk_hot_boards b CROSS JOIN LATERAL jsonb_array_elements(b.items) x(item) " +
    "UNION ALL SELECT a.item,2,a.as_of,a.board_key,false FROM desk_hot_archive a " +
    "UNION ALL SELECT d.item,3,d.observed_at,'',d.owner_id<>'' FROM desk_hot_direction_results d WHERE d.team_id=$1 AND (d.owner_id='' OR d.owner_id=$2) " +
    "AND d.item#>>'{screen,relevance}' IS DISTINCT FROM 'low' " +
    "UNION ALL SELECT x.item,4,f.succeeded_at,'legacy',false FROM desk_feed_cache f CROSS JOIN LATERAL jsonb_array_elements(f.items) x(item)" +
    "), matches AS (" +
    "SELECT *,($3<>'' AND coalesce(nullif(item->>'provider',''),item->>'source')=$3 AND item->>'id'=$4) AS by_id FROM available " +
    "WHERE ($4<>'' AND item->>'id'=$4) OR ($5<>'' AND split_part(item->>'url','#',1)=$5)) " +
    "SELECT item,observed,board,personal FROM matches WHERE by_id OR ($5<>'' AND split_part(item->>'url','#',1)=$5) " +
    "ORDER BY by_id DESC NULLS LAST,source_order,observed DESC NULLS LAST LIMIT 1",
    [actor.teamId, actor.id, ref.provider, ref.id, ref.url])
  if (!result) return null
  const { item } = result
  const provider = clip(item.provider || item.source, 220)
  const id = clip(String(item.id ?? ''), 500)
  const url = canonicalHotUrl(item.url)
  const boardKey=result.board==='today'?item.boardKey:result.board
  let acquisition=item.acquisition
  if (boardKey && item.fetchedVia) {
    const {rows:[saved]}=await db.query('SELECT acquisition FROM desk_hot_archive WHERE board_key=$1 AND item_id=$2',[boardKey,id])
    acquisition=visibleAcquisition(saved?.acquisition,actor.teamId)
  }
  return { item, provider, id, url, acquisition, key: result.board===''&&item.sourceKey||hotSourceKey({ provider, id, url }),
    board: result.board, personal: result.personal, observed: result.observed }
}

function mustKey(req) {
  const key = req.headers['idempotency-key']
  if (typeof key !== 'string' || !key.length || key.length > 200) throw failure(422, '缺少本次收进灵感的标识')
}
function readingSignal() {
  const caller = modelTask.getStore()?.signal
  const timeout = AbortSignal.timeout(100000)
  return caller ? AbortSignal.any([caller, timeout]) : timeout
}

function sourceFrom(found, page) {
  const { item, provider, id, url, key, board, personal, observed } = found
  const image = materialUrl(item.image ?? item.imageUrl) || null
  return {
    type: 'hot', provider, id, url, sourceKey: key, sourceName: clip(item.source || provider, 220), boardKey: board,
    originalTitle: clip(item.title, 1500), originalSummary: clip(item.summary || item.description, 6000),
    excerpt: page?.text ?? '', readBy: page?.readBy ?? '',
    ...(page?.readByMemberId && {readByMemberId:page.readByMemberId}),
    ...(found.acquisition && {acquisition:found.acquisition}), publishedAt: item.publishedAt ?? null,
    image, imageUrl: image, observedAt: item.observedAt ?? observed ?? null, fetchedAt: new Date().toISOString(),
    privateDiscovery: personal, repo: clip(item.repo, 220), packageName: clip(item.packageName, 220),
    releaseVersion: clip(item.version, 100), references: personal ? [] : (Array.isArray(item.references) ? item.references : [])
  }
}

async function saveCapture(pool, req, found, note, read = readSource) {
  const exists = await transaction(pool, req, false, (tx, actor) => existingHotIdea(tx, actor, found))
  const page = !exists && found.url ? await read(pool, req.actor, found.url, { signal: readingSignal() }) : undefined
  const translations = exists ? {} : await cachedHotChinese(pool, req.actor, { ...found.item,
    url: found.url, description: page?.description || found.item.description, excerpt: page?.text
  })
  return transaction(pool, req, true, async (tx, actor) => {
    const known = await existingHotIdea(tx, actor, found)
    const source = known?.data?.source ?? { ...sourceFrom(found, page), ...translations }
    const idea = known ? toRecord(known) : await createIdea(tx, actor, {
      title: source.originalTitle, body: source.excerpt || source.originalSummary || source.originalTitle, source
    }, { trustedSource: true, activityOrigin:ideaActivityOrigin(req.headers) })
    const saved = note === undefined ? null : await insertHotNote(tx, actor, idea.id, note)
    await tx.query('UPDATE desk_hot_analyses SET idea_id=$4 WHERE team_id=$1 AND owner_id=$2 AND source_key=$3 AND idea_id IS NULL',
      [actor.teamId, actor.id, found.key, idea.id])
    return { idea, alreadyCollected: !!known, readBy: source.readBy ?? '', ...(saved && { noteId: saved.id, note: saved }) }
  })
}

export async function captureHot(pool, req, ref, { note, read = readSource } = {}) {
  mustKey(req)
  const replay = await storedWrite(pool, req)
  if (replay) return replay
  const found = await findHotItem(pool, req.actor, ref)
  if (!found) throw failure(404, '这条热点已经过期，请刷新后再收')
  return saveCapture(pool, req, found, note, read)
}

async function createWebIdea(pool, req, read) {
  mustKey(req)
  const replay = await storedWrite(pool, req)
  if (replay) return replay.idea ?? replay
  const input = req.body ?? {}
  const url = canonicalHotUrl(clip(input.url, 4096))
  if (!url) throw failure(400, '需要有效的网页链接')
  if (input.matchHotspot === true) {
    const item = await findHotItem(pool, req.actor, { url })
    if (item) return (await saveCapture(pool, req, item, undefined, read)).idea
  }
  const findWeb = async (db, actor) => (await db.query(
    "SELECT * FROM desk_records WHERE team_id=$1 AND author_id=$2 AND kind='idea' AND archived_at IS NULL " +
    "AND data->'source'->>'type'='web' AND split_part(data->'source'->>'url','#',1)=$3 ORDER BY created_at DESC,id DESC LIMIT 1",
    [actor.teamId, actor.id, url])).rows[0]
  const known = input.matchHotspot ? await transaction(pool, req, false, findWeb) : null
  const page = known ? null : await read(pool, req.actor, url, { signal: readingSignal() })
  return transaction(pool, req, true, async (tx, actor) => {
    const latest = input.matchHotspot ? await findWeb(tx, actor) : null
    if (latest) return toRecord(latest)
    const title = input.title === undefined || input.title === '' ? page?.title || url : input.title
    const body = input.body === undefined || input.body === '' ? page?.text || url : input.body
    return createIdea(tx, actor, {
      title, body, kind: input.kind ?? 'web', tags: input.tags, data: input.data,
      source: { type: 'web', url, excerpt: page?.text ?? '', readBy: page?.readBy ?? '',
        ...(page?.readByMemberId && {readByMemberId:page.readByMemberId}), fetchedAt: new Date().toISOString() }
    }, { trustedSource: true, activityOrigin:ideaActivityOrigin(req.headers) })
  })
}

async function projectFacts(pool, actor, item, signal) {
  const repo = clip(item.repo, 220)
  if (!/^[\w-][\w.-]*\/[\w-][\w.-]*$/.test(repo)) return {}
  try {
    const token = await githubToken(pool, actor.teamId)
    const response = await fetch('https://api.github.com/repos/' + repo, {
      headers: { 'user-agent': 'team-media-desk', accept: 'application/vnd.github+json',
        ...(token && { authorization: 'Bearer ' + token }) },
      signal: AbortSignal.any([AbortSignal.timeout(6000), signal]), redirect: 'error'
    })
    if (!response.ok) return {}
    const data = await response.json()
    return { license: data?.license?.spdx_id, stars: data?.stargazers_count, updatedAt: data?.updated_at }
  } catch (error) {
    signal.throwIfAborted()
    return {}
  }
}

function analysisView(row) {
  return row ? { id: row.id, ideaId: row.idea_id, runId: row.run_id, result: row.result, basis: row.basis,
    readBy: row.read_by, ...(row.read_by==='member' && {readByMemberId:row.owner_id}), createdAt: row.created_at, model: row.model_label ?? '', version: row.card_version ?? null } : null
}

export function registerHotCapture(app, pool, { readSource: read = readSource, readImage, readProject = projectFacts } = {}) {
  app.post(prefix + '/hotspots/capture', async req => {
    const note = req.body?.note === undefined ? undefined : noteBody(req.body.note)
    const { note: _saved, ...capture } = await captureHot(pool, req, req.body?.ref, { note, read })
    return capture
  })
  app.post(prefix + '/hotspots/idea-notes', async req => {
    const note = noteBody(req.body?.draft)
    const capture = await captureHot(pool, req, req.body?.ref, { note, read })
    return { ideaId: capture.idea.id, ...capture.note }
  })
  app.post(prefix + '/ideas/from-web', req => createWebIdea(pool, req, read))
  app.get(prefix + '/hotspots/analysis', async req => {
    const found = await findHotItem(pool, req.actor, req.query)
    if (!found) return { analysis: null }
    const { rows: [row] } = await pool.query(
      'SELECT a.*,r.model_label,r.card_version FROM desk_hot_analyses a LEFT JOIN desk_ai_runs r ON r.team_id=a.team_id AND r.id=a.run_id ' +
      'WHERE a.team_id=$1 AND a.owner_id=$2 AND a.source_key=$3 ORDER BY a.created_at DESC,a.id DESC LIMIT 1',
      [req.actor.teamId, req.actor.id, found.key])
    return { analysis: analysisView(row) }
  })
  app.get(prefix + '/ideas/:id/analyses', req => transaction(pool, req, false, async (tx, actor) => {
    const idea = await find(tx, actor, 'idea', req.params.id)
    const { rows } = await tx.query(
      'SELECT a.*,r.model_label,r.card_version FROM desk_hot_analyses a LEFT JOIN desk_ai_runs r ON r.team_id=a.team_id AND r.id=a.run_id ' +
      'WHERE a.team_id=$1 AND a.idea_id=$2 ORDER BY a.created_at DESC,a.id DESC',
      [actor.teamId, idea.id])
    return { items: rows.map(analysisView) }
  }))
  app.post(prefix + '/hotspots/analysis', async (req, reply) => {
    mustKey(req)
    const replay = await storedWrite(pool, req)
    if (replay) return reply.code(202).send(replay)
    const actor = req.actor
    const found = await findHotItem(pool, actor, req.body?.ref)
    if (!found) throw failure(404, '这条热点已经过期，请刷新后再分析')
    const info = await startOperation(pool, req, 'hot-analysis', { kind: 'hotspot', id: found.key }, 2,
      async ({ signal, operationId, commit }) => {
        const { item, url } = found
        const page = url ? await read(pool, actor, url, { signal }) : null
        const [topics, facts, matches, model] = await Promise.all([
          hotDirectionTopics(pool, actor), readProject(pool, actor, item, signal),
          pool.query("SELECT id,title FROM desk_records WHERE team_id=$1 AND kind='material' AND archived_at IS NULL AND " +
            "coalesce(data#>>'{card,state}','published')<>'draft' AND " +
            "($2<>'' AND ($2=data#>>'{source,url}' OR $2=data->>'materialUrl')) ORDER BY id LIMIT 20", [actor.teamId, url]),
          personalModel(pool, actor)
        ])
        const image = materialUrl(item.image ?? item.imageUrl)
        const visual = image && readImage && model.capabilities.vision ? await readImage(image, signal).catch(() => '') : ''
        signal.throwIfAborted()
        const evidence = [
          ['标题', item.title], ['摘要', item.summary || item.description],
          ['原文摘录及仓库事实', [page?.text || '未读取',
            Object.keys(facts).length ? JSON.stringify(facts) : ''].filter(Boolean).join('\n')],
          ['配图', visual ? '已提供配图' : '未读取配图'],
          ['团队方向', topics.team.filter(row => row.active).map(row => row.label).join('\n')],
          ['个人方向', topics.personal.filter(row => row.active).map(row => row.label).join('\n')],
          ['同来源素材', JSON.stringify(matches.rows)]
        ].map(([label, value], index) => ({ id: 'E' + (index + 1), label, text: String(value ?? ''),
          source: { kind: 'hotspot', id: found.key, field: label, ...(index === 2 && { readBy: page?.readBy ?? '' }) } }))
        const basis = visual ? '含配图' : page?.readBy ? '原文已读' : '仅摘要'
        const { value, run } = await runTask(pool, actor, 'T1', 'main', {
          evidence, payload: { basis }, signal, operationId, subject: { kind: 'hotspot', id: found.key },
          images: visual ? [{ type: 'image_url', image_url: { url: visual } }] : []
        })
        commit(async (tx, current) => {
          const idea = await existingHotIdea(tx, current, found)
          const { rows: [row] } = await tx.query(
            'INSERT INTO desk_hot_analyses(team_id,id,owner_id,source_key,idea_id,run_id,result,basis,read_by) ' +
            'VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9) RETURNING *',
            [current.teamId, randomUUID(), current.id, found.key, idea?.id ?? null, run.id, JSON.stringify(value), basis,
              page?.readBy ?? ''])
          return analysisView({ ...row, model_label: run.model, card_version: run.cardVersion })
        })
        return null
      }, tiers.medium)
    return reply.code(202).send(info)
  })
}
