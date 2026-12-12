import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  unlink,
  writeFile
} from 'node:fs/promises'
import { homedir } from 'node:os'
import { extname, join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { saveProduction } from './export.js'

const component = (value) => createHash('sha256').update(value).digest('hex').slice(0, 24)
const pending = new Map()
const manifestName = '.team-export-manifest.json'
const identifier = (value) =>
  typeof value === 'string' &&
  value.length > 0 &&
  !/[\\/\x00-\x1f]/.test(value) &&
  value !== '.' &&
  value !== '..'
const safeName = (name) =>
  String(name || 'file')
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, '_')
    .replace(/[. ]+$/, '')
    .slice(0, 90) || 'file'
const text = (value) => JSON.stringify(value, null, 2) + '\n'

async function checkFile(path) {
  try {
    const s = await lstat(path)
    if (s.isSymbolicLink() || !s.isFile()) throw Error('导出目标中有同名目录或链接，请移动后重试')
    return true
  } catch (err) {
    if (err.code === 'ENOENT') return false
    throw err
  }
}
async function checksum(path) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex')
}
async function checkedDir(parent, child) {
  const path = join(parent, child)
  await mkdir(path, { recursive: true })
  const st = await lstat(path)
  if (st.isSymbolicLink() || !st.isDirectory()) throw Error('导出目标包含目录链接')
  return path
}
async function response(fetchTeam, path) {
  const res = await fetchTeam(path)
  if (!res.ok)
    throw Object.assign(new Error('导出读取失败 HTTP ' + res.status), { statusCode: res.status })
  return res
}

export async function exportRecord({ teamId, collection, id, userId, fetchTeam, exportRoot }) {
  if (!['drafts', 'artifacts'].includes(collection) || ![teamId, id, userId].every(identifier))
    throw Error('导出目标无效')
  const root = resolve(
    exportRoot || process.env.TEAM_EXPORT_DIR || join(homedir(), 'Documents', '团队社媒工作台')
  )
  await mkdir(root, { recursive: true })
  const base = await realpath(root)
  const folder = await checkedDir(
    base,
    collection + '-' + component(JSON.stringify([teamId, userId, id]))
  )
  const previous = pending.get(folder) || Promise.resolve()
  const action = previous
    .catch(() => {})
    .then(() => writeRecord(folder, { teamId, collection, id, userId, fetchTeam }))
  pending.set(folder, action)
  try {
    return await action
  } finally {
    if (pending.get(folder) === action) pending.delete(folder)
  }
}

async function writeRecord(folder, { teamId, collection, id, userId, fetchTeam }) {
  const base = '/v1/teams/' + encodeURIComponent(teamId)
  const record = await (
    await response(fetchTeam, base + '/' + collection + '/' + encodeURIComponent(id))
  ).json()
  if (
    record.id !== id ||
    record.teamId !== teamId ||
    (collection === 'drafts' && record.authorId !== userId)
  )
    throw Error('导出响应与当前记录不一致')
  const workspace = await mkdtemp(join(folder, '.team-export-'))
  try {
    const filesDir = await checkedDir(workspace, 'sources'),
      out = await checkedDir(workspace, 'output')
    const downloaded = new Map(),
      ordered = []
    const prod = record.data?.production || {},
      plan = prod.plan || {}
    const attachments = record.data?.attachments || [],
      imgs = prod.assets || []
    const download = async (value) => {
      const file = typeof value === 'string' ? { id: value } : value
      if (!identifier(file?.id)) throw Error('附件编号无效')
      if (downloaded.has(file.id)) return downloaded.get(file.id)
      const res = await response(fetchTeam, base + '/files/' + encodeURIComponent(file.id))
      const name = safeName(file.name),
        suffix = extname(name)
      const temp =
        component(file.id) + (/^\.[a-z0-9]{1,8}$/i.test(suffix) ? suffix.toLowerCase() : '.bin')
      const path = join(filesDir, temp)
      if (!res.body) throw Error('附件没有返回数据')
      await pipeline(Readable.fromWeb(res.body), createWriteStream(path, { flags: 'wx' }))
      if (Number.isSafeInteger(file.size) && (await stat(path)).size !== file.size)
        throw Error('附件大小与记录不一致')
      const info = { id: file.id, name, src: 'media-desk/files/' + temp, path }
      downloaded.set(file.id, info)
      return info
    }
    for (const [i, attachment] of attachments.entries()) {
      const file = await download(attachment)
      const filename = String(i + 1).padStart(3, '0') + '-' + file.name
      await copyFile(file.path, join(out, filename))
      ordered.push({ id: file.id, file: filename })
    }
    const assetMap = new Map()
    for (const entry of imgs)
      if (entry.file) assetMap.set(entry.target, (await download(entry.file)).src)
    const images = (plan.images || []).map((el, i) => ({ ...el, src: assetMap.get('image:' + i) }))
    const shots = (plan.shots || record.data?.storyboard || []).map((el, i) => ({
      ...el,
      src: assetMap.get('shot:' + i)
    }))
    const exported = await saveProduction(
      {
        title: record.title,
        article: record.body,
        cover: { src: assetMap.get('cover') },
        images,
        shots,
        savedPath: out
      },
      { filesDir, exportDir: out }
    )
    const snapshot = '作品记录.json'
    await writeFile(join(out, snapshot), text({ record, attachments: ordered }))
    const files = [...exported.files, ...ordered.map((x) => x.file), snapshot],
      hashes = {},
      backups = []
    let old = {}
    const manifest = join(folder, manifestName)
    if (await checkFile(manifest)) {
      try {
        const prior = JSON.parse(await readFile(manifest, 'utf8'))
        old = prior.hashes || {}
      } catch {
        /* preserve unrecognized files on next write */
      }
    }
    for (const filename of files) {
      const from = join(out, filename),
        to = join(folder, filename)
      hashes[filename] = await checksum(from)
      if (await checkFile(to)) {
        const existing = await checksum(to)
        if (existing === hashes[filename]) continue
        if (existing !== old[filename]) {
          const backup = filename + '.手改备份-' + randomUUID()
          await rename(to, join(folder, backup))
          backups.push(backup)
        }
      }
      await rename(from, to)
    }
    for (const [file, hash] of Object.entries(old)) {
      if (!identifier(file) || file.startsWith('.') || Object.hasOwn(hashes, file)) continue
      // An attachment removed in the new revision may have been edited locally.
      // Leave those edits in place; discard only files that are byte-for-byte our own prior output.
      const to = join(folder, file)
      if ((await checkFile(to)) && (await checksum(to)) === hash) await unlink(to)
    }
    await writeFile(join(workspace, 'manifest'), text({ version: record.version, hashes }))
    await rename(join(workspace, 'manifest'), manifest)
    return { path: folder, files, backups }
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
}
