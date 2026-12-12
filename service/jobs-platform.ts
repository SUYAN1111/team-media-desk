import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { setTimeout as pause } from 'node:timers/promises'
import { httpError } from './jobs-feed.ts'

function masterKey() {
  const key = Buffer.from(process.env.TEAM_MEDIA_SECRET_KEY || '', 'base64')
  if (key.length !== 32) throw httpError(503, '发布连接需要配置 32 字节的 TEAM_MEDIA_SECRET_KEY')
  return key
}
export function seal(value: unknown) {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', masterKey(), iv)
  const data = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()])
  return [iv, cipher.getAuthTag(), data].map((b) => b.toString('base64')).join('.')
}
export function unseal(text: string) {
  const [iv, tag, data] = text.split('.').map((s) => Buffer.from(s, 'base64'))
  const cipher = createDecipheriv('aes-256-gcm', masterKey(), iv)
  cipher.setAuthTag(tag)
  return JSON.parse(Buffer.concat([cipher.update(data), cipher.final()]).toString('utf8'))
}

// Only a response to the final publishing call can supply a delivery receipt.
async function remote(url: string, options: RequestInit, request = fetch, publishing = false) {
  let res: Response
  try {
    res = await request(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(60000) })
  } catch {
    throw Object.assign(new Error('平台网络请求未得到响应'), { uncertain: publishing })
  }
  if (!res.ok)
    throw Object.assign(httpError(502, '平台返回 HTTP ' + res.status), {
      upstreamStatus: res.status,
      uncertain: publishing && (res.status >= 500 || res.status === 408)
    })
  try {
    return await res.json()
  } catch {
    throw Object.assign(new Error('平台响应无法解析'), { uncertain: publishing })
  }
}
export function tokenRequest(params: Record<string, string>, app, request = fetch) {
  const id = app?.clientId
  if (!id) throw httpError(403, 'X 发布应用尚未配置，请在「账号与 API」检查连接')
  const headers: Record<string, string> = { 'Content-Type': 'application/x-www-form-urlencoded' }
  if (app.clientSecret)
    headers.Authorization = 'Basic ' + Buffer.from(id + ':' + app.clientSecret).toString('base64')
  return remote(
    'https://api.x.com/2/oauth2/token',
    { method: 'POST', headers, body: new URLSearchParams({ ...params, client_id: id }) },
    request
  )
}
export async function telegramCall(token: string, name: string, body: object, request = fetch) {
  if (!/^\d+:[\w-]+$/.test(token)) throw httpError(400, 'Bot token 格式错误')
  const response = await remote(
    'https://api.telegram.org/bot' + token + '/' + name,
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
    request
  )
  if (response?.ok !== true || !response.result) throw httpError(502, 'Telegram 未确认此次操作')
  return response.result
}
export async function telegramCheck(token: string, target: string, request = fetch) {
  const call = (name, body) => telegramCall(token, name, body, request)
  const bot = await call('getMe', {})
  if (bot.is_bot !== true || !Number.isSafeInteger(bot.id) || bot.id <= 0) throw httpError(502, 'Telegram 未返回有效的 Bot 身份')
  const chat = await call('getChat', { chat_id: target })
  if (chat.type !== 'channel' || !Number.isSafeInteger(chat.id)) throw httpError(400, '目标需要是 Telegram 频道')
  const member = await call('getChatMember', { chat_id: chat.id, user_id: bot.id })
  if (member.status !== 'creator' && !(member.status === 'administrator' && member.can_post_messages === true))
    throw httpError(403, 'Bot 缺少频道发帖权限')
  return { id: String(chat.id), label: chat.title }
}

type FilePart = { name: string; type: string; bytes: Buffer }
function mediaKind(type: string) {
  if (type.startsWith('video/')) return 'video'
  if (type.startsWith('image/')) return 'photo'
  throw httpError(400, '发布附件须为图片或视频')
}
export function checkMedia(platform: string, text: string, types: string[]) {
  const kinds = types.map(mediaKind)
  if (!text.trim() && !types.length) throw httpError(400, '请填写文案或选择媒体')
  if (platform === 'telegram') {
    if (types.length > 10 || [...text].length > (types.length ? 1024 : 4096))
      throw httpError(400, 'Telegram 文案或相册超出限制，请调整平台预览')
    if (types.length > 1 && types.includes('image/gif')) throw httpError(400, 'Telegram 动画需单独发送')
  } else if (
    types.length > 4 ||
    (types.length > 1 && (kinds.includes('video') || types.includes('image/gif')))
  ) {
    throw httpError(400, 'X 可选四张图片、一张 GIF 或一个视频')
  }
}
async function telegramPublish(token: string, target: string, text: string, files: FilePart[], request) {
  const form = new FormData()
  form.set('chat_id', target)
  let method = 'sendMessage'
  if (!files.length) form.set('text', text)
  else if (files.length === 1) {
    const [file] = files
    const kind = file.type === 'image/gif' ? 'animation' : mediaKind(file.type)
    method = kind === 'video' ? 'sendVideo' : kind === 'animation' ? 'sendAnimation' : 'sendPhoto'
    form.set(kind, new Blob([new Uint8Array(file.bytes)], { type: file.type }), file.name)
    form.set('caption', text)
  } else {
    method = 'sendMediaGroup'
    form.set(
      'media',
      JSON.stringify(
        files.map((file, i) => {
          const key = 'file' + i
          form.set(key, new Blob([new Uint8Array(file.bytes)], { type: file.type }), file.name)
          return {
            type: mediaKind(file.type),
            media: 'attach://' + key,
            ...(i === 0 ? { caption: text } : {})
          }
        })
      )
    )
  }
  const { result, ok } = await remote(
    'https://api.telegram.org/bot' + token + '/' + method,
    { method: 'POST', body: form },
    request,
    true
  )
  const rows = Array.isArray(result) ? result : [result]
  const ids = rows.map((r) => Number(r?.message_id))
  const albumId = rows[0]?.media_group_id
  const date = new Date(rows[0]?.date * 1000)
  return {
    confirmed:
      ok === true && ids.length === Math.max(files.length, 1) && new Set(ids).size===ids.length &&
      rows.every(r=>String(r?.chat?.id)===target) && ids.every((id) => Number.isSafeInteger(id) && id > 0) &&
      (files.length < 2 || Boolean(albumId) && rows.every(r => r.media_group_id === albumId)),
    chatId: String(rows[0]?.chat?.id || target),
    ids,
    mediaGroupId: rows[0]?.media_group_id || null,
    sentAt: Number.isSafeInteger(rows[0]?.date) && rows[0].date > 0 && Number.isFinite(date.getTime()) ? date.toISOString() : null
  }
}

function xRequest(token: string, path: string, body?: object, request = fetch, publishing = false) {
  return remote(
    'https://api.x.com/2/' + path,
    {
      method: body === undefined ? 'GET' : 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    },
    request,
    publishing
  )
}
export function xUser(token: string) {
  return xRequest(token, 'users/me')
}
export function xPost(token: string, id: string, request = fetch) {
  return xRequest(
    token,
    'tweets/' + encodeURIComponent(id) + '?tweet.fields=author_id,created_at,attachments,entities', undefined, request
  )
}
async function uploadX(token: string, file: FilePart, request) {
  const cat = file.type.startsWith('video/')
    ? 'tweet_video'
    : file.type === 'image/gif'
      ? 'tweet_gif'
      : 'tweet_image'
  const prefix = 'media/upload'
  const send = (path, body?) => xRequest(token, path, body, request)
  let data
  if (cat === 'tweet_image') {
    if (file.bytes.length > 5 * 1024 * 1024) throw httpError(400, 'X 图片超过 5 MiB')
    ;({ data } = await send(prefix, { media: file.bytes.toString('base64'), media_category: cat }))
  } else {
    const init = await send(prefix + '/initialize', {
      total_bytes: file.bytes.length,
      media_type: file.type,
      media_category: cat
    })
    const id = init?.data?.id
    if (!id) throw httpError(502, 'X 未返回媒体编号')
    const chunk = 3 * 1024 * 1024
    for (let start = 0; start < file.bytes.length; start += chunk) {
      await send(prefix + '/' + id + '/append', {
        segment_index: start / chunk,
        media: file.bytes.subarray(start, start + chunk).toString('base64')
      })
    }
    const final = await send(prefix + '/' + id + '/finalize', {})
    data = { ...init.data, ...final.data, id }
  }
  const id = data?.id
  if (!id) throw httpError(502, 'X 未返回媒体编号')
  let key = data.media_key
  for (let i = 0; data?.processing_info && data.processing_info.state !== 'succeeded'; i++) {
    if (i >= 40 || data.processing_info.state === 'failed') throw httpError(502, 'X 媒体未完成处理')
    await pause(Math.min(15, Math.max(1, Number(data.processing_info.check_after_secs) || 1)) * 1000)
    ;({ data } = await send(prefix + '?command=STATUS&media_id=' + encodeURIComponent(id)))
    key ||= data?.media_key
  }
  return {id, key: key || null}
}

export async function publish(
  connection,
  secret,
  text: string,
  files: FilePart[],
  request = fetch,
  beforeSend = async (_media: object[] = []) => {}
) {
  checkMedia(
    connection.platform,
    text,
    files.map((f) => f.type)
  )
  if (connection.platform === 'telegram') {
    await beforeSend(files.map(f => ({ size:f.bytes.length, sha256:createHash('sha256').update(f.bytes).digest('hex') })))
    return telegramPublish(secret.token, connection.target_id, text, files, request)
  }
  const uploaded = []
  for (const file of files) uploaded.push(await uploadX(secret.access_token, file, request))
  const ids = uploaded.map(f => f.id)
  await beforeSend(uploaded)
  const result = await xRequest(
    secret.access_token,
    'tweets',
    { ...(text ? { text } : {}), ...(ids.length ? { media: { media_ids: ids } } : {}) },
    request,
    true
  )
  const rawId = result?.data?.id
  const id = typeof rawId === 'string' && /^[1-9]\d{0,19}$/.test(rawId) ? rawId : null
  let sentAt=null
  if (id && connection.target_id) {
    try {
      const {data}=await xPost(secret.access_token,id,request)
      if(data?.id===id && data.author_id===connection.target_id && Number.isFinite(Date.parse(data.created_at)))
        sentAt=new Date(data.created_at).toISOString()
    } catch {
      // The create response already confirmed delivery. The worker retries only the timestamp lookup.
    }
  }
  return { confirmed:!!id,ids:id ? [id] : [],sentAt }

}
