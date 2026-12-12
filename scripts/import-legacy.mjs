import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { readFile, realpath, stat } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

export const usage = `先列出自己要认领的旧卡：
  node scripts/import-legacy.mjs --state "/备份/media-desk/state.json"
再仅导入选中的卡和附件：
  node scripts/import-legacy.mjs --state "/备份/media-desk/state.json" --source "旧工作台一" --team TEAM --api https://工作台服务 --claim 卡号1 --claim 卡号2
设置 TEAM_IMPORT_TOKEN 为本人可使用该团队的令牌。相同来源名称和卡号可安全重复运行。`

function web(value) {
  try {
    const url = new URL(value)
    return ['https:', 'http:'].includes(url.protocol) ? url.href : undefined
  } catch {
    return undefined
  }
}

function priorTime(value) {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value))
    ? new Date(value).toISOString()
    : undefined
}

async function checked(path) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex')
}

export async function migrateLegacy({
  state,
  files,
  api,
  team,
  token,
  source,
  claim = [],
  fetchImpl = fetch,
  onResult = () => {}
}) {
  const { items } = JSON.parse(await readFile(state, 'utf8'))
  if (!Array.isArray(items)) throw new Error('所选 JSON 没有旧工作台的 items 数组')
  const eligible = items.filter((row) => row && !row.sample && typeof row.id === 'string')
  if (!claim.length) {
    return eligible.map((row) => ({
      id: row.id,
      title: row.title || '',
      date: priorTime(row.createdAt),
      oldStatus: row.status
    }))
  }
  if (!team || !token || !source || !api) throw new Error('认领需要工作台地址、团队、备份标识和个人令牌')
  const origin = new URL(api)
  if (
    origin.username ||
    origin.password ||
    origin.search ||
    origin.hash ||
    !(
      origin.protocol === 'https:' ||
      (origin.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname))
    )
  )
    throw new Error('请使用受信的 HTTPS 服务地址或本机地址')
  const base = origin.href.replace(/\/$/, '') + '/v1/teams/' + encodeURIComponent(team)
  const picked = [...new Set(claim)].map((id) => {
    const hits = eligible.filter((row) => row.id === id)
    if (hits.length !== 1) throw new Error('该编号缺失、重复或属于示例：' + id)
    return hits[0]
  })
  async function call(path, body, headers, streaming = false) {
    const res = await fetchImpl(base + path, {
      method: 'POST',
      body,
      redirect: 'error',
      headers: { ...headers, authorization: 'Bearer ' + token },
      ...(streaming ? { duplex: 'half' } : {})
    })
    if (!res.ok) throw new Error('迁移失败 ' + res.status + ' ' + (await res.text()).slice(0, 240))
    return res.json()
  }
  const fileMap = new Map()
  async function media(asset, role, attachments, external) {
    const value = asset?.src
    if (!value) return
    const url = web(value)
    if (url) {
      external.push({ role, url })
      return
    }
    const match = /^\/?media-desk\/files\/([\w.-]+)$/.exec(value)
    if (!match) {
      if (/^\/?media-desk\/assets\/[\w.-]+$/.test(value)) {
        external.push({ role, legacyAsset: value })
        return
      }
      throw new Error('无法解析旧附件引用：' + String(value).slice(0, 100))
    }
    const name = match[1]
    if (name === '.' || name === '..') throw new Error('旧附件名无效')
    if (!fileMap.has(name)) {
      const root = await realpath(files || join(dirname(state), 'files'))
      const path = await realpath(join(root, name)),
        inside = relative(root, path)
      if (
        isAbsolute(inside) ||
        inside.startsWith('..' + sep) ||
        inside === '..' ||
        !(await stat(path)).isFile()
      )
        throw new Error('附件不在选定的旧文件目录')
      const digest = await checked(path)
      const descriptor = await call(
        '/migration/files/' + digest + '?name=' + encodeURIComponent(name),
        createReadStream(path),
        { 'content-type': 'application/octet-stream' },
        true
      )
      fileMap.set(name, { ...descriptor, sha256: digest })
    }
    attachments.push({ ...fileMap.get(name), role })
  }
  const output = []
  for (const row of picked) {
    const attachments = [],
      external = []
    await media(row.media, 'original', attachments, external)
    if (row.media?.poster) await media({ src: row.media.poster }, 'poster', attachments, external)
    const idea = {
      title: row.title,
      body: row.body || '',
      tags: Array.isArray(row.tags) ? row.tags : [],
      kind: row.kind || 'note',
      data: {
        attachments,
        legacyMedia: external,
        legacy: {
          id: row.id,
          createdAt: priorTime(row.createdAt),
          publishedAt: priorTime(row.publishedAt),
          status: row.status,
          source: row.source,
          url: web(row.url),
          parentId: row.parentId
        }
      }
    }
    const drafts = []
    const p = row.production
    if (p && (p.article || p.title || p.cover || p.images?.length || p.shots?.length)) {
      const files = [],
        links = []
      await media(p.cover, 'cover', files, links)
      for (const image of p.images || []) await media(image, 'image', files, links)
      for (const shot of p.shots || []) await media(shot, 'shot', files, links)
      const script = (p.shots || []).map(({ shot, seconds, visual, voice, prompt }) => ({
        shot,
        seconds,
        visual,
        voice,
        prompt
      }))
      drafts.push({
        title: p.title || row.title,
        body: p.article || '',
        kind: p.format || 'article',
        data: {
          attachments: files,
          legacyMedia: links,
          coverText: p.coverText,
          outline: p.outline,
          facts: p.facts,
          storyboard: script,
          format: p.format
        }
      })
    }
    for (const [format, variant] of Object.entries(row.drafts || {})) {
      if (typeof variant?.text === 'string' && variant.text)
        drafts.push({
          title: row.title,
          body: variant.text,
          kind: format,
          data: { legacyEditedAt: priorTime(variant.at), format }
        })
    }
    const key = createHash('sha256')
      .update(JSON.stringify(['legacy', source, row.id]))
      .digest('hex')
    const result = await call(
      '/migration/cards',
      JSON.stringify({ sourceId: source, legacyId: row.id, idea, drafts }),
      { 'content-type': 'application/json', 'idempotency-key': key }
    )
    output.push(result)
    onResult(result)
  }
  return output
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({
    options: {
      state: { type: 'string' },
      files: { type: 'string' },
      api: { type: 'string' },
      source: { type: 'string' },
      team: { type: 'string' },
      claim: { type: 'string', multiple: true },
      help: { type: 'boolean' }
    }
  })
  if (values.help || !values.state) {
    console.log(usage)
    process.exitCode = values.help ? 0 : 1
  } else {
    try {
      const result = await migrateLegacy({
        ...values,
        token: process.env.TEAM_IMPORT_TOKEN,
        onResult: (row) => console.log(JSON.stringify(row))
      })
      if (!values.claim?.length) console.table(result)
    } catch (err) {
      console.error(err.message)
      process.exitCode = 1
    }
  }
}
