import { randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, unlink } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { Transform, Readable } from 'node:stream'
import { GetObjectCommand, DeleteObjectCommand } from '@aws-sdk/client-s3'
import { objectClient } from './object-store.ts'
import { Upload } from '@aws-sdk/lib-storage'
import { failure } from './auth.ts'
import { visibleMaterialVersionSql } from './visibility.ts'
import { fileLimit, safeType, typeFor } from './file-types.ts'
import { fileRedirect, registerDirectFiles } from './direct-files.ts'

function storage() {
  if (process.env.TEAM_LOCAL_FILES) return { directory: process.env.TEAM_LOCAL_FILES }
  if (!process.env.S3_BUCKET) throw failure(503, '请先配置私有文件存储')
  return {
    s3: objectClient(),
    bucket: process.env.S3_BUCKET
  }
}
export async function canUseFile(pool: any, team: string, user: string, id: string, { lock = false, materialReference = false } = {}) {
  const { rows } = await pool.query(
    `SELECT 1 FROM desk_files f WHERE f.id=$1 AND f.team_id=$2 AND f.state='ready'
    AND EXISTS(SELECT 1 FROM team_members m WHERE m.team_id=f.team_id AND m.user_id=$3 AND m.active)
    AND (f.owner_id=$3 OR EXISTS (SELECT 1 FROM desk_records r JOIN desk_versions v ON v.team_id=r.team_id AND v.id=r.id, LATERAL jsonb_array_elements(
      (CASE WHEN jsonb_typeof(v.snapshot->'data'->'attachments')='array' THEN v.snapshot->'data'->'attachments' ELSE '[]'::jsonb END)
      || (CASE WHEN r.kind='artifact' AND jsonb_typeof(v.snapshot->'data'->'handoff'->'package')='object'
           THEN jsonb_build_array(v.snapshot->'data'->'handoff'->'package') ELSE '[]'::jsonb END)
    ) a WHERE r.team_id=f.team_id AND (r.kind IN ('idea','material','artifact') OR r.author_id=$3)
      AND (r.kind<>'material' OR ${visibleMaterialVersionSql('v', 'r', '$3')})
      ${materialReference ? "AND r.kind='material' AND coalesce(v.snapshot#>>'{data,card,state}','published')='published'" : ''}
      AND (a->>'id'=f.id OR a=to_jsonb(f.id))))${lock ? ' FOR SHARE OF f' : ''}`,
    [id, team, user]
  )
  return !!rows.length
}

/** Resolve already validated attachment ids and hold ready file rows while writing their references. */
export async function ownReadyFiles(tx, actor, ids: string[], message = '部分上传文件不可用或不属于本人') {
  const ordered = [...new Set(ids)]
  if (!ordered.length) return []
  const { rows } = await tx.query(
    "SELECT id,name,mime AS type,size FROM desk_files WHERE team_id=$1 AND owner_id=$2 AND state='ready' " +
    "AND id=ANY($3::text[]) ORDER BY id FOR SHARE",
    [actor.teamId, actor.id, ordered])
  const files = new Map(rows.map(row => [row.id, { ...row, size: Number(row.size) }]))
  if (ordered.some(id => !files.has(id))) throw failure(403, message)
  return ordered.map(id => files.get(id))
}
async function metadata(pool: any, team: string, id: string) {
  const result = await pool.query(
    "SELECT * FROM desk_files WHERE team_id=$1 AND id=$2 AND state='ready'",
    [team, id]
  )
  if (!result.rows.length) throw failure(404, '文件不存在')
  return result.rows[0]
}
async function openObject(row: any, range?: { start: number; end: number }) {
  const store = storage()
  if (store.directory) return createReadStream(join(store.directory, row.object_key), range)
  const object = await store.s3!.send(
    new GetObjectCommand({
      Bucket: store.bucket,
      Key: row.object_key,
      Range: range && `bytes=${range.start}-${range.end}`
    })
  )
  return object.Body as Readable
}
export async function readFileBytes(pool: any, team: string, id: string, { maxBytes = Infinity, headBytes = 0 } = {}) {
  const row = await metadata(pool, team, id)
  if (headBytes > 0) {
    const size = Math.min(Number(row.size), headBytes)
    if (!Number.isSafeInteger(size) || size < 1) return { bytes: Buffer.alloc(0), name: row.name, type: row.mime }
    return readObjectBytes(row, size, file => openObject(file, { start: 0, end: size - 1 }))
  }
  if (Number(row.size) > maxBytes) throw failure(422, '文件超过可读取大小')
  return readObjectBytes(row, maxBytes)
}

async function readObjectBytes(row: any, maxBytes = Infinity, open = openObject) {
  const chunks = []
  let size = 0
  for await (const chunk of await open(row)) {
    size += chunk.length
    if (size > maxBytes) throw failure(400, '视觉输入图片超过 8 MB')
    chunks.push(Buffer.from(chunk))
  }
  return { bytes: Buffer.concat(chunks, size), name: row.name, type: row.mime }
}

export async function readVisionImage(pool: any, team: string, user: string, id: string, supported: boolean, open = openObject) {
  if (!await canUseFile(pool, team, user, id)) throw failure(403, '图片不可见')
  if (!supported) return null
  const row = await metadata(pool, team, id)
  const maxBytes = 8_000_000
  const size = Number(row.size)
  if (!['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(row.mime) ||
      !Number.isSafeInteger(size) || size < 0 || size > maxBytes)
    throw failure(400, '视觉输入仅支持不超过 8 MB 的 PNG、JPEG、WebP 或 GIF')
  return readObjectBytes(row, maxBytes, open)
}
export async function saveFile(pool: any, team: string, owner: string, name: string, input: Readable, stagedId?: string) {
  const id = stagedId || randomUUID(),
    key = stagedId ? 'stage-' + stagedId : randomUUID(),
    store = storage()
  name = name.replace(/[\\/\x00-\x1f]/g, '_').slice(0, 200) || 'attachment'
  const mime = typeFor(name)
  let size = 0
  const meter = new Transform({
    transform(chunk, _, done) {
      size += chunk.length
      done(size > fileLimit ? failure(413, '文件过大') : null, chunk)
    }
  })
  const forget = async () =>
    store.directory
      ? unlink(join(store.directory, key)).catch(() => {})
      : store.s3!.send(new DeleteObjectCommand({ Bucket: store.bucket, Key: key })).catch(() => {})
  try {
    if (store.directory) {
      await mkdir(store.directory, { recursive: true })
      await pipeline(input, meter, createWriteStream(join(store.directory, key), { flags: 'wx' }))
    } else {
      const transfer = new Upload({
        client: store.s3!,
        params: { Bucket: store.bucket, Key: key, Body: meter, ContentType: mime },
        queueSize: 2
      })
      await Promise.all([pipeline(input, meter), transfer.done()])
    }
    await pool
      .query(
        "INSERT INTO desk_files(id,team_id,owner_id,name,mime,size,object_key,state) SELECT $1,$2,$3,$4,$5,$6,$7,'ready' WHERE EXISTS (SELECT 1 FROM team_members WHERE team_id=$2 AND user_id=$3 AND active) RETURNING id",
        [id, team, owner, name, mime, size, key]
      )
      .then((r: any) => {
        if (!r.rows.length) throw failure(403, '访问已撤销')
      })
    return { id, name, type: mime, size }
  } catch (error) {
    await forget()
    throw error
  }
}

export async function deleteFileObject(key: string) {
  const store = storage()
  if (store.directory) {
    const root=resolve(store.directory), path=resolve(root,key)
    const subpath=relative(root,path)
    if (!subpath||isAbsolute(subpath)||subpath==='..'||subpath.startsWith('..'+sep))
      throw new Error('文件对象路径无效')
    await unlink(path).catch(error => {
      if (error.code !== 'ENOENT') throw error
    })
  } else {
    await store.s3!.send(new DeleteObjectCommand({Bucket: store.bucket, Key: key}))
  }
}

// The caller owns a locked staging entry for this file and has not published its ID.
export async function discardStagedFile(db: any, team: string, id: string) {
  const row = (await db.query('SELECT object_key FROM desk_files WHERE team_id=$1 AND id=$2 FOR UPDATE', [team, id])).rows[0]
  // A crash during upload may have left the object before inserting its desk_files row.
  await deleteFileObject(row?.object_key || 'stage-' + id)
  await db.query('DELETE FROM desk_files WHERE team_id=$1 AND id=$2', [team, id])
}
export function registerFiles(app: any, pool: any) {
  app.addContentTypeParser('application/octet-stream', (_req: any, payload: any, done: any) =>
    done(null, payload)
  )
  const prefix = '/v1/teams/:teamId/files'
  registerDirectFiles(app,pool)
  app.post(prefix, async (req: any) => {
    if (!process.env.TEAM_LOCAL_FILES && process.env.S3_BUCKET)
      throw failure(409, '此服务使用对象存储直传，请更新工作台插件')
    if (!(req.body instanceof Readable) || typeof req.query.name !== 'string')
      throw failure(400, '需要文件名和二进制文件')
    return saveFile(pool, req.actor.teamId, req.actor.id, req.query.name, req.body)
  })
  app.get(prefix + '/:id', async (req: any, reply: any) => {
    const { id } = req.params,
      team = req.actor.teamId
    if (!(await canUseFile(pool, team, req.actor.id, id))) throw failure(404, '无法查看该文件')
    const row = await metadata(pool, team, id),
      size = Number(row.size)
    const header = req.headers.range
    let range
    if (header) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(header)
      if (m && (m[1] || m[2])) {
        const start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]))
        const end = m[1] && m[2] ? Math.min(size - 1, Number(m[2])) : size - 1
        if (start <= end && start < size) range = { start, end }
      }
      if (!range)
        return reply
          .code(416)
          .header('content-range', 'bytes */' + size)
          .send()
    }
    if (await fileRedirect(reply,row,req.method,req.query?.download==='1')) return reply
    if (range) reply.code(206).header('content-range', `bytes ${range.start}-${range.end}/${size}`)
    reply
      .header('cache-control', 'private, no-store')
      .header('x-content-type-options', 'nosniff')
      .header('content-security-policy', "default-src 'none'; sandbox")
      .header('accept-ranges', 'bytes')
      .header('content-length', range ? range.end - range.start + 1 : size)
      .type(safeType(row.mime))
    return reply.send(await openObject(row, range))
  })
}
