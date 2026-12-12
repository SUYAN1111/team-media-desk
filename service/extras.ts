import { imageBuffer } from '../src/images.js'
import { registerHotCapture } from './hot-capture.ts'
import { randomUUID } from 'node:crypto'
import { Readable } from 'node:stream'
import { createStyleRecord, transaction } from './core.ts'
import { failure } from './auth.ts'
import { saveFile } from './files.ts'
import { personalModel } from './personal-model.ts'
import { referenceExcerpt, styleToVoice } from '../src/style.js'
import { tiers } from '../src/capability-rules.js'
import { readSource } from './source-reader.ts'
import { startOperation } from './operations.ts'
import { runTask } from './task-runner.ts'
import { proposeRules } from '../src/learn.js'
import { createMonidRunner, fetchAccount, parseAccountUrl } from '../src/monid.js'
import { harvestPreview, pinnedRequest } from '../src/harvest.js'
import { rememberHotExcerpt } from './hotspot-search.ts'
import { registerMaterialAi } from './material-ai.ts'

const prefix = '/v1/teams/:teamId'
const monid = createMonidRunner()

async function hotAnalysisImage(address: string, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(8000)
  const response = await pinnedRequest(new URL(address), { signal: signal ? AbortSignal.any([signal, timeout]) : timeout })
  const limit = 2 * 1024 * 1024
  if (!response.body) return ''
  const reader = response.body.getReader()
  try {
    if (!response.ok || !/^image\/(png|jpeg|webp|gif)(;|$)/i.test(response.headers.get('content-type') || '') ||
        Number(response.headers.get('content-length')) > limit) return ''
    const chunks: Buffer[] = []
    let length = 0
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      length += value.byteLength
      if (length > limit) return ''
      chunks.push(Buffer.from(value))
    }
    const { buffer, ext } = imageBuffer(Buffer.concat(chunks))
    const mime = ext === '.jpg' ? 'jpeg' : ext.slice(1)
    return 'data:image/' + mime + ';base64,' + buffer.toString('base64')
  } finally { await reader.cancel().catch(() => {}) }
}

function strings(raw: any, max: number) {
  if (raw === undefined) return []
  if (!Array.isArray(raw) || raw.length > max || raw.some((x) => typeof x !== 'string'))
    throw failure(400, '输入列表无效')
  return [...new Set<string>(raw)]
}

async function suggestions(db: any, actor: any) {
  const { rows } = await db.query(
    "SELECT title,body,data FROM desk_records WHERE team_id=$1 AND author_id=$2 AND kind='draft' AND data->'production'->>'aiArticle' IS NOT NULL",
    [actor.teamId, actor.id]
  )
  const prefs =
    (
      await db.query('SELECT data FROM desk_preferences WHERE team_id=$1 AND user_id=$2', [
        actor.teamId,
        actor.id
      ])
    ).rows[0]?.data || {}
  const rules = Array.isArray(prefs.rules)
    ? prefs.rules.filter((r: any) => r && typeof r.name === 'string' && typeof r.rule === 'string')
    : []
  const items = rows.map((r: any) => ({
    title: r.title,
    production: { aiArticle: r.data.production.aiArticle, article: r.body }
  }))
  return {
    rules,
    styleId: prefs.styleId,
    suggested: proposeRules({ items, skills: rules, metrics: [] }).map((r: any) => ({
      ...r,
      status: 'suggested'
    }))
  }
}

async function loadPublicAccount(url: any) {
  if (process.env.TEAM_MONID_ENABLED !== '1') throw failure(503, '部署环境尚未启用 Monid 公开数据查询')
  const account = typeof url === 'string' && parseAccountUrl(url)
  if (!account) throw failure(400, '请输入支持平台的完整公开账号主页地址')
  const batch = await fetchAccount(account, monid).catch((err: any) => {
    throw failure(err.status || 502, err.message)
  })
  return { account, ...batch }
}

async function publishedCopy(tx: any, actor: any, id: string) {
  // Use the sender's frozen outgoing text. Platform responses, metrics and the editable artifact are separate data.
  const { rows } = await tx.query(
    `SELECT d.id, d.body, d.artifact_id, d.artifact_version
     FROM desk_deliveries d WHERE d.id=$1 AND d.team_id=$2 AND d.owner_id=$3 AND d.status='sent'
       AND NOT EXISTS (SELECT 1 FROM desk_post_monitor m WHERE m.delivery_id=d.id AND m.redacted)`,
    [id, actor.teamId, actor.id]
  )
  if (!rows.length) throw failure(404, '这条已发布作品不可用')
  if (!rows[0].body.trim()) throw failure(422, '这条发布记录没有可学习的文字')
  return rows[0]
}

async function stylePosts(tx, actor, ids, lock = false) {
  const { rows } = await tx.query(
    'SELECT id,title,body FROM desk_import_posts WHERE team_id=$1 AND owner_id=$2 AND id=ANY($3::text[]) ' +
    'ORDER BY array_position($3::text[],id)' + (lock ? ' FOR SHARE' : ''),
    [actor.teamId, actor.id, ids]
  )
  return rows
}

export async function registerExtras(app: any, pool: any, providers: any = {}) {
  registerMaterialAi(app, pool, providers.materialAi)
  registerHotCapture(app, pool, { readImage: hotAnalysisImage, ...providers.hotCapture })
  app.post(prefix + '/source-preview', async (req: any) => {
    const url = req.body?.url
    if (typeof url !== 'string' || url.length > 4096) throw failure(400, '来源网址无效')
    const preview = await harvestPreview(url, pinnedRequest).catch(() => {
      throw failure(422, '无法预览该公开页面，可以打开来源原文')
    })
    await rememberHotExcerpt(pool, req.actor.teamId, url, preview.excerpt)
    return preview
  })
  app.get(prefix + '/styles/published/:deliveryId', async (req: any) =>
    transaction(pool, req, false, async (tx, actor) => {
      const copy = await publishedCopy(tx, actor, req.params.deliveryId)
      return { text: copy.body }
    })
  )
  async function extractStyle(req: any, reply: any, preview: boolean) {
    const { name = '', text = '', urls, postIds, deliveryId } = req.body || {}
    if (typeof name !== 'string' || typeof text !== 'string')
      throw failure(400, '名称和样本文字必须是文本')
    const links = strings(urls, 6),
      ids = strings(postIds, 40)
    if (deliveryId !== undefined && (typeof deliveryId !== 'string' || !deliveryId || !preview || text || links.length || ids.length))
      throw failure(400, '每次只学习这一条发布记录的实际文案')
    if (!text.trim() && !links.length && !ids.length && !deliveryId)
      throw failure(400, '请选择样本作品、粘贴旧稿或提供网页')
    const { posts, copy } = await transaction(pool, req, false, async (tx, actor) => {
      if (deliveryId) return { posts: [], copy: await publishedCopy(tx, actor, deliveryId) }
      const rows = ids.length ? await stylePosts(tx, actor, ids) : []
      if (rows.length !== ids.length) throw failure(404, '部分已选作品不可用')
      return { posts: rows, copy: null }
    })
    const actor = req.actor
    const info = await startOperation(pool, req, 'style-extract', copy && { kind: 'delivery', id: copy.id }, 2,
      async ({ signal, operationId, commit }) => {
        const pages = await Promise.all(links.map(url => readSource(pool, actor, url, { signal })))
        if (pages.some(page => !page.text)) throw failure(400, '来源网页无法读取，请粘贴原文')
        const parts = [copy?.body || text, ...posts.map(post => post.title + '\n' + post.body), ...pages.map(page => page.text)]
        const sample = parts.filter(Boolean).join('\n\n').slice(0, 16000)
        if (!sample.trim()) throw failure(400, '请选择样本作品、粘贴旧稿或提供网页')
        const { value: normalized, run } = await runTask(pool, actor, 'T14', 'main', {
          evidence: [{ id: 'E1', label: '原文样本', text: sample,
            source: copy ? { kind: 'delivery', id: copy.id, version: copy.artifact_version, field: 'body' } : { kind: 'style-sample' } }],
          payload: { name }, signal, operationId
        })
        const style = {
          ...normalized, reference: referenceExcerpt(sample), sourceUrls: links, sourcePostIds: ids,
          ...(copy && { source: { type: 'published-copy', deliveryId: copy.id,
            artifactId: copy.artifact_id, artifactVersion: copy.artifact_version } }),
          aiTask: { id: 'T14', version: run.cardVersion, model: run.model, runId: run.id }
        }
        commit(async (tx, current) => {
          if (copy) {
            const currentCopy = await publishedCopy(tx, current, copy.id)
            if (currentCopy.artifact_version !== copy.artifact_version || currentCopy.body !== copy.body)
              throw failure(409, '来源文案已更新')
          }
          if (posts.length) {
            const currentPosts = await stylePosts(tx, current, ids, true)
            if (currentPosts.length !== posts.length || currentPosts.some((row, index) =>
              row.title !== posts[index].title || row.body !== posts[index].body))
              throw failure(409, '来源作品已更新')
          }
          if (!preview) return createStyleRecord(tx, current, style)
          await tx.query('DELETE FROM desk_style_previews WHERE team_id=$1 AND expires_at<=now()', [current.teamId])
          const previewId = randomUUID()
          await tx.query('INSERT INTO desk_style_previews(id,team_id,owner_id,style) VALUES($1,$2,$3,$4)',
            [previewId, current.teamId, current.id, JSON.stringify(style)])
          return { previewId, style }
        })
        return null
      }, tiers.medium)
    return reply.code(202).send(info)
  }
  app.post(prefix + '/styles/extract', (req, reply) => extractStyle(req, reply, false))
  app.post(prefix + '/styles/previews', (req, reply) => extractStyle(req, reply, true))
  app.post(prefix + '/styles/previews/:id/save', async (req: any) =>
    transaction(pool, req, true, async (tx, actor) => {
      const id = req.params.id
      const { rows } = await tx.query(
        'SELECT style,saved_id FROM desk_style_previews WHERE id=$1 AND team_id=$2 AND owner_id=$3 AND expires_at>now() FOR UPDATE',
        [id, actor.teamId, actor.id]
      )
      if (!rows.length) throw failure(404, '预览已失效，请重新提炼风格')
      const preview = rows[0]
      if (preview.saved_id) return (await tx.query(
        'SELECT snapshot FROM desk_versions WHERE id=$1 AND team_id=$2 AND version=1',
        [preview.saved_id, actor.teamId]
      )).rows[0].snapshot
      if (preview.style.source?.deliveryId) await publishedCopy(tx, actor, preview.style.source.deliveryId)
      const card = await createStyleRecord(tx, actor, preview.style)
      await tx.query('UPDATE desk_style_previews SET saved_id=$2 WHERE id=$1', [id, card.id])
      return card
    })
  )
  app.get(prefix + '/writing/rules', async (req: any) =>
    transaction(pool, req, false, async (tx, actor) => {
      const { rules, suggested, styleId } = await suggestions(tx, actor)
      const canExport = rules.some((rule: any) => rule.status === 'active') || Boolean(styleId && (
        await tx.query("SELECT 1 FROM desk_records WHERE team_id=$1 AND id=$2 AND kind='style'", [actor.teamId, styleId])
      ).rowCount)
      return { items: [...rules, ...suggested], canExport }
    })
  )
  // Native Work suggestions enter the same personal list that the style page reviews.
  app.post(prefix + '/writing/rules', async (req: any) =>
    transaction(pool, req, true, async (tx, actor) => {
      const name = typeof req.body?.name === 'string' ? req.body.name.trim() : ''
      const rule = typeof req.body?.rule === 'string' ? req.body.rule.trim() : ''
      if (!name || name.length > 100 || !rule || rule.length > 2000)
        throw failure(400, '请提供规则名称（最多 100 字）及写法（最多 2000 字）')
      const { rules, suggested } = await suggestions(tx, actor)
      const prior = [...rules, ...suggested].find((r: any) => r.name === name)
      if (prior) {
        if (prior.rule === rule) return { rule: prior }
        throw failure(409, '已有同名规则，请另起名称')
      }
      const entry = { name, rule, source: 'Work 对话', status: 'suggested' }
      await tx.query(
        `INSERT INTO desk_preferences(team_id,user_id,data) VALUES($1,$2,$3::jsonb)
         ON CONFLICT(team_id,user_id) DO UPDATE SET data=desk_preferences.data||EXCLUDED.data`,
        [actor.teamId, actor.id, JSON.stringify({ rules: [...rules, entry] })]
      )
      return { rule: entry }
    })
  )
  app.put(prefix + '/writing/rules', async (req: any) =>
    transaction(pool, req, true, async (tx, actor) => {
      const { name, status } = req.body || {}
      if (!['active', 'disabled'].includes(status)) throw failure(400, '写作规则状态无效')
      const { rules, suggested } = await suggestions(tx, actor)
      const target = [...rules, ...suggested].find((r: any) => r.name === name)
      if (!target) throw failure(404, '没有这条写作建议')
      const updated = [...rules.filter((r: any) => r.name !== name), { ...target, status }]
      await tx.query(
        `INSERT INTO desk_preferences(team_id,user_id,data) VALUES($1,$2,$3::jsonb)
      ON CONFLICT(team_id,user_id) DO UPDATE SET data=desk_preferences.data||EXCLUDED.data`,
        [actor.teamId, actor.id, JSON.stringify({ rules: updated })]
      )
      return { items: updated }
    })
  )
  app.post(prefix + '/writing/rules/revise', async (req: any) =>
    transaction(pool, req, true, async (tx, actor) => {
      const { name, expectedRule, expectedStatus, replacement, remove } = req.body || {}
      const { rules } = await suggestions(tx, actor)
      const prior = rules.find((rule: any) => rule.name === name)
      if (!prior) throw failure(404, '请先选择已保存在本人名下的规则')
      if (prior.rule !== expectedRule || prior.status !== expectedStatus)
        throw failure(409, '这条规则已发生变化，请重新读取')
      if (remove !== true && (typeof replacement !== 'string' || !replacement.trim() || replacement.length > 2000))
        throw failure(400, '请填写 1 至 2000 字的新规则')
      const entry = remove === true ? null : { ...prior, rule: replacement.trim() }
      const next = rules.flatMap((r: any) => r.name !== name ? [r] : entry ? [entry] : [])
      await tx.query(
        `UPDATE desk_preferences SET data=jsonb_set(data,'{rules}',$3::jsonb)
         WHERE team_id=$1 AND user_id=$2`,[actor.teamId,actor.id,JSON.stringify(next)]
      )
      return entry ? {rule:entry} : {removed:name}
    })
  )
  app.get(prefix + '/writing/skill', async (req: any) =>
    transaction(pool, req, false, async (tx, actor) => {
      const prefs =
        (
          await tx.query('SELECT data FROM desk_preferences WHERE team_id=$1 AND user_id=$2', [
            actor.teamId,
            actor.id
          ])
        ).rows[0]?.data || {}
      const style = prefs.styleId
        ? (
            await tx.query(
              "SELECT title,body,data FROM desk_records WHERE team_id=$1 AND id=$2 AND kind='style'",
              [actor.teamId, prefs.styleId]
            )
          ).rows[0]
        : null
      const rules = (Array.isArray(prefs.rules) ? prefs.rules : []).filter(
        (r: any) => r?.status === 'active'
      )
      if (!rules.length && !style) throw failure(400, '请先选择常用风格或启用本人写作规则')
      const voice = style ? styleToVoice({ ...style.data, name: style.title, summary: style.body }) : ''
      const text =
        [
          '---',
          'name: team-media-writing',
          'description: 使用本人保存的写作风格和规则。',
          '---',
          '',
          '# 我的写作风格',
          '',
          voice,
          ...rules.map((r: any) => '- ' + r.name + '：' + r.rule)
        ].join('\n') + '\n'
      return { filename: 'SKILL.md', text }
    })
  )
  app.post(prefix + '/images/test', async (req: any) => {
    const image = providers.image ? await providers.image() : await (await personalModel(pool,req.actor)).image('纸船漂在平静水面，铅笔画', AbortSignal.timeout(140000))
    return transaction(pool, req, true, (tx, actor) =>
      saveFile(tx, actor.teamId, actor.id, 'trial' + (image.ext.startsWith('.') ? image.ext : '.' + image.ext), Readable.from([image.buffer]))
    )
  })
  app.get(prefix + '/imports/posts', async (req: any) =>
    transaction(pool, req, false, async (tx, actor) => ({
      items: (
        await tx.query(
          `SELECT id,platform,account_id AS "accountId",title,body,url,published_at AS "publishedAt"
    FROM desk_import_posts WHERE team_id=$1 AND owner_id=$2 ORDER BY published_at DESC NULLS LAST,id`,
          [actor.teamId, actor.id]
        )
      ).rows
    }))
  )
  app.post(prefix + '/imports/accounts', async (req: any) => {
    const { account, profile, posts, cost } = await (providers.account || loadPublicAccount)(
      req.body?.url
    )
    return transaction(pool, req, true, async (tx, actor) => {
      let added = 0
      for (const p of posts) {
        const id = randomUUID()
        const result = await tx.query(
          `INSERT INTO desk_import_posts(id,team_id,owner_id,platform,account_id,external_id,title,body,url,published_at,profile)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb)
          ON CONFLICT(team_id,owner_id,platform,account_id,external_id) DO UPDATE SET title=EXCLUDED.title,body=EXCLUDED.body,url=EXCLUDED.url,
          profile=EXCLUDED.profile,observed_at=now(),published_at=coalesce(EXCLUDED.published_at,desk_import_posts.published_at) RETURNING id`,
          [
            id,
            actor.teamId,
            actor.id,
            account.platform,
            account.id,
            p.id,
            p.title || '',
            p.body || '',
            p.url,
            p.publishedAt,
            JSON.stringify(profile)
          ]
        )
        const saved = result.rows[0].id
        if (saved === id) added++
        const { views, likes, comments, shares, saves } = p
        await tx.query(
          'INSERT INTO desk_import_reads(post_id,counts) VALUES($1,$2::jsonb) ON CONFLICT DO NOTHING',
          [saved, JSON.stringify({ views, likes, comments, shares, saves })]
        )
      }
      return { added, count: posts.length, accountId: account.id, cost }
    })
  })
}
