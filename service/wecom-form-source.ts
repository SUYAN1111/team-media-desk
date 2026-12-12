import { Readable } from 'node:stream'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createReadStream } from 'node:fs'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, isAbsolute } from 'node:path'
import { failure } from './auth.ts'

type FormConfig = {
  corpId: string, secret: string, docId: string, sheetId: string,
  fields?: {title?: string, body?: string}
}
type FileCell = { name: string, url: string, image?: boolean }
const maxBytes = 512 * 1024 * 1024
const api = 'https://qyapi.weixin.qq.com/cgi-bin/'
const credentialsByTransport = new WeakMap<typeof fetch, Map<string,{until:number,value:Promise<string>}>>()
const run = promisify(execFile)
const listOf = (v: any) => Array.isArray(v) ? v : v == null ? [] : [v]
const webLink = (v: any) => {
  try {
    const u = new URL(v)
    return ['http:', 'https:'].includes(u.protocol) && !u.username && !u.password ? u.href : ''
  } catch { return '' }
}
function cellText(value: any) {
  return listOf(value).map(v => {
    if (typeof v === 'string') return v
    const url = webLink(v?.link)
    return [v?.text, url && url !== v?.text ? url : ''].filter(Boolean).join(' ')
  }).join('').trim()
}
function fieldMatches(field: any, key?: string) {
  return !!key && [field.field_id, field.field_title].includes(key)
}
function internalUser(value: any) {
  const users = listOf(value)
  if (users.length !== 1) return ''
  const entry = users[0]
  if (!entry || (entry.id_type != null && Number(entry.id_type) !== 1)) return ''
  const id = entry.user_id ?? entry.userid
  return typeof id === 'string' ? id : ''
}
function nextOffset(page: any, current: number) {
  if (!page.has_more) return
  if (!Number.isSafeInteger(page.next) || page.next <= current) throw failure(502, '企微返回的分页位置有误，请重试')
  return page.next as number
}
function mapRecord(row: any, fields: any[], config: FormConfig) {
  const values = row.values || {}, files: FileCell[] = [], links: string[] = []
  let userid = '', editor = '', title = '', body = ''
  for (const field of fields) {
    const value = values[field.field_id], type = field.field_type
    if (type === 'FIELD_TYPE_CREATED_USER') userid = internalUser(value)
    else if (type === 'FIELD_TYPE_MODIFIED_USER') editor = internalUser(value)
    else if (type === 'FIELD_TYPE_IMAGE' || type === 'FIELD_TYPE_ATTACHMENT') {
      for (const item of listOf(value)) {
        const image = type === 'FIELD_TYPE_IMAGE'
        const url = webLink(image ? item?.image_url : item?.file_url)
        let name = String(item?.name || item?.title || (image ? '企微图片' : '企微附件'))
        if (!image && item?.file_ext && !/\.[\w]{1,12}$/.test(name) && /^[a-z0-9]{1,12}$/i.test(item.file_ext)) name += '.' + item.file_ext.toLowerCase()
        const onlineDocument = ['Folder','30','50','51','52','53','54','55','70'].includes(String(item?.file_type)) ||
          /^https:\/\/doc\.weixin\.qq\.com\/(?:doc|sheet|smartsheet|slide|mind|flowchart|forms)\//i.test(url)
        if (!image && url && onlineDocument) {
          links.push(name + ' ' + url)
        } else files.push({name, url, image})
      }
    } else if (type === 'FIELD_TYPE_URL') {
      for (const item of listOf(value)) {
        const text = cellText(item)
        if (text) links.push(text)
      }
    } else if (fieldMatches(field, config.fields?.title || '标题')) title = cellText(value)
    else if (fieldMatches(field, config.fields?.body || '灵感')) body = cellText(value)
  }
  if (typeof row.record_id !== 'string' || !row.record_id) throw failure(502, '企微记录缺少编号，请重试')
  const pairingAllowed = (!editor || editor === userid) &&
    (!row.updater_name || !row.creator_name || row.updater_name === row.creator_name)
  const created = row.create_time ? new Date(Number(row.create_time)) : undefined
  const submittedAt = created && Number.isFinite(created.getTime()) ? created.toISOString() : undefined
  return {id:row.record_id, userid, title, body:[body, ...new Set(links)].filter(Boolean).join('\n'), attachments:files, pairingAllowed, submittedAt}
}

function downloadUrl(raw: string) {
  const link = webLink(raw)
  if (!link) throw failure(422, '企微尚未提供附件下载地址')
  const u = new URL(link)
  const domains = ['weixin.qq.com','qpic.cn','wecom.work','wework.qlogo.cn','wework.qcloud.com']
  if (u.protocol !== 'https:' || u.port ||
      !domains.some(domain => u.hostname === domain || u.hostname.endsWith('.' + domain))) {
    throw failure(422, '附件下载地址不属于已支持的企微文件服务')
  }
  return u
}
function imageExtension(b: Buffer) {
  if (b.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) return 'png'
  if (b[0] === 255 && b[1] === 216 && b[2] === 255) return 'jpg'
  if (['GIF87a','GIF89a'].includes(b.toString('ascii',0,6))) return 'gif'
  if (b.toString('ascii',0,4) === 'RIFF' && b.toString('ascii',8,12) === 'WEBP') return 'webp'
}
async function checkedFile(input: Readable, file: FileCell) {
  const iterator = input[Symbol.asyncIterator]()
  const first: Buffer[] = []
  let size = 0
  try {
    while (size < 512) {
      const part = await iterator.next()
      if (part.done) break
      const b = Buffer.from(part.value)
      first.push(b)
      size += b.length
    }
    const head = Buffer.concat(first), ext = imageExtension(head)
    if (size === 0 || size > maxBytes || /^\s*(?:<!doctype\s+html|<html\b|<head\b|<script\b)/i.test(head.toString('utf8',0,512)) ||
        ((file.image || /\.(?:jpe?g|gif|webp|png)$/i.test(file.name)) && !ext) ||
        (/\.xlsx$/i.test(file.name) && !head.subarray(0,4).equals(Buffer.from('504b0304','hex'))) ||
        (/\.xls$/i.test(file.name) && !head.subarray(0,8).equals(Buffer.from('d0cf11e0a1b11ae1','hex')))) {
      throw failure(422, '未取到附件原文件，请检查企微的下载权限')
    }
    const stream = Readable.from((async function* () {
      try {
        yield* first
        while (true) {
          const part = await iterator.next()
          if (part.done) break
          size += part.value.length
          if (size > maxBytes) throw failure(413, '附件超过 512 MB')
          yield part.value
        }
      } finally { input.destroy() }
    })())
    stream.once('close', () => input.destroy())
    return Object.assign(stream, {fileName: ext ? file.name.replace(/\.(?:jpe?g|gif|webp|png)$/i,'') + '.' + ext : file.name})
  } catch (e) { input.destroy(); throw e }
}
async function diskFile(config: FormConfig, url: URL) {
  const binary = process.env.WECOM_FORM_CLI
  if (!binary || !isAbsolute(binary) || process.env.WECOM_FORM_CLI_SOURCE !== [config.corpId,config.docId,config.sheetId].join('/')) {
    throw failure(422, '微盘仅返回了分享链接，请管理员为这张表配置微盘原文件下载')
  }
  const directory = await mkdtemp(join(tmpdir(), 'wecom-form-')), path = join(directory, 'attachment')
  const clean = () => rm(directory, {recursive:true, force:true}).catch(() => {})
  try {
    await run(binary, ['disk','files','download','--json',JSON.stringify({url:url.href}),'--output',path],
      {windowsHide:true,timeout:60000,maxBuffer:65536})
    const info = await stat(path)
    if (!info.isFile() || !info.size || info.size > maxBytes) throw Error()
    const stream = createReadStream(path)
    stream.once('close', clean)
    return stream
  } catch {
    await clean()
    throw failure(422, '微盘原文件下载失败，请检查服务账号的文件权限')
  }
}

export function wecomFormSource(config: FormConfig, fetcher: typeof fetch = fetch) {
  let fields: any[] | undefined
  let ownerIndexVersion: number | undefined
  let creatorFilterChecked = false
  const ownerIndex = new Map<string,string>()
  const checkedOwners = new Set<string>()
  let credentials = credentialsByTransport.get(fetcher)
  if (!credentials) { credentials = new Map(); credentialsByTransport.set(fetcher,credentials) }
  const key = createHash('sha256').update(config.corpId).update('\0').update(config.secret).digest('hex')
  async function requestJson(url: URL, body?: any) {
    let data: any
    try {
      const r = await fetcher(url, {method: body ? 'POST' : 'GET', redirect:'error', signal:AbortSignal.timeout(15000),
        ...(body ? {headers:{'content-type':'application/json'}, body:JSON.stringify(body)} : {})})
      if (!r.ok) throw Error()
      data = await r.json()
    } catch { throw failure(502, '暂时连不上企业微信，请稍后重试') }
    return data
  }
  function accessToken() {
    const now = Date.now(), existing = credentials!.get(key)
    if (existing && existing.until > now) return existing.value
    for (const [id,item] of credentials!) if (item.until <= now) credentials!.delete(id)
    const entry = {until:now+15000, value:Promise.resolve('')}
    entry.value = (async () => {
      const url = new URL('gettoken',api)
      url.searchParams.set('corpid', config.corpId)
      url.searchParams.set('corpsecret', config.secret)
      const data = await requestJson(url)
      if (typeof data.access_token !== 'string' || !data.access_token) throw failure(422,'企微应用认证失败，请检查企业 ID、应用 Secret 和可信 IP（' + Number(data.errcode || 0) + '）')
      entry.until = now + Math.max(1, Number(data.expires_in || 7200) - 120) * 1000
      return data.access_token
    })().catch(err => { if (credentials!.get(key) === entry) credentials!.delete(key); throw err })
    credentials!.set(key,entry)
    return entry.value
  }
  async function call(path: string, body: any) {
    for (let n=0; n<2; n++) {
      const url = new URL('wedoc/smartsheet/' + path, api)
      const pending = accessToken()
      url.searchParams.set('access_token',await pending)
      const page = await requestJson(url, {docid:config.docId, sheet_id:config.sheetId, ...body})
      if (!page.errcode) return page
      if (n === 0 && [40014,42001].includes(Number(page.errcode))) {
        if (credentials!.get(key)?.value === pending) credentials!.delete(key)
        continue
      }
      throw failure(422, '企微未能读取智能表格，请检查文档权限、文档和子表 ID（' + Number(page.errcode) + '）')
    }
  }
  async function columns() {
    if (fields) return fields
    const result: any[] = []
    let offset: number | undefined = 0
    while (offset !== undefined) {
      const page = await call('get_fields', {offset,limit:1000})
      const received = page.fields || []
      result.push(...received)
      if (page.has_more) offset = nextOffset(page,offset)
      else if (result.length < Number(page.total)) {
        if (!received.length) throw failure(502,'企微未返回完整的字段列表')
        offset += received.length
      } else break
    }
    if (!result.some(f => f.field_type === 'FIELD_TYPE_CREATED_USER')) {
      throw failure(422, '请在企微智能表格添加系统「创建人」列，并要求企业成员登录填写')
    }
    if (!result.some(f => f.field_type === 'FIELD_TYPE_TEXT' && fieldMatches(f,config.fields?.body || '灵感'))) {
      throw failure(422, '找不到灵感正文列，请核对表里的文本列名或字段 ID')
    }
    fields = result
    return result
  }
  // Some smart sheets expose only a creator display name. Ask WeCom which rows
  // match a known internal ID on the system field; equal display names prove nothing.
  async function verifyOwners(schema: any[], version: number | undefined, ids: string[]) {
    if (!version || ownerIndexVersion !== version) {
      ownerIndex.clear()
      checkedOwners.clear()
      creatorFilterChecked = false
      ownerIndexVersion = version
    }
    const creator = schema.find(f => f.field_type === 'FIELD_TYPE_CREATED_USER')
    for (const userid of new Set(ids)) {
      if (!userid || checkedOwners.has(userid)) continue
      const condition = {field_id:creator.field_id, field_type:'FIELD_TYPE_CREATED_USER',
        operator:'OPERATOR_IS',user_value:{value:[userid]}}
      const query = {key_type:'CELL_VALUE_KEY_TYPE_FIELD_ID',field_ids:[creator.field_id],...(version ? {ver:version} : {})}
      if (!creatorFilterChecked) {
        // A tenant that ignores creator filters would otherwise attribute every row
        // to the sole candidate. No creator can be both equal and unequal to one ID.
        const control = await call('get_records',{...query,limit:1,offset:0,filter_spec:{
          conjunction:'CONJUNCTION_AND',conditions:[condition,{...condition,operator:'OPERATOR_IS_NOT'}]}})
        if (control.records?.length || control.has_more || Number(control.total)>0) {
          throw failure(422,'企微未能按系统创建人核对账号，请检查创建人列和应用读取权限')
        }
        creatorFilterChecked = true
      }
      let offset: number | undefined = 0
      do {
        const page = await call('get_records',{...query,offset,limit:1000,
          filter_spec:{conjunction:'CONJUNCTION_AND',conditions:[condition]}})
        for (const row of page.records || []) {
          if (typeof row.record_id !== 'string') continue
          const prior = ownerIndex.get(row.record_id)
          ownerIndex.set(row.record_id,prior === undefined || prior === userid ? userid : '')
        }
        offset = nextOffset(page,offset)
      } while (offset !== undefined)
      checkedOwners.add(userid)
    }
  }
  return {
    async list(cursor?: string, candidateIds: string[] = []) {
      const schema = await columns()
      const [offset, version] = (cursor || '0').split(':').map(Number)
      const page = await call('get_records', {offset,limit:100, ...(version ? {ver:version} : {}),key_type:'CELL_VALUE_KEY_TYPE_FIELD_ID'})
      const next = nextOffset(page,offset)
      const records = (page.records || []).map((row: any) => mapRecord(row,schema,config))
      if (candidateIds.length && records.some((row: any) => !row.userid)) {
        await verifyOwners(schema,page.ver || version,candidateIds)
        for (const row of records) if (!row.userid) row.userid = ownerIndex.get(row.id) || ''
      }
      return {records,
        nextCursor:next === undefined ? undefined : [next,page.ver || version || 0].join(':')}
    },
    async download(file: FileCell) {
      let url = downloadUrl(file.url)
      for (let hop=0; hop<5; hop++) {
        if (url.hostname === 'drive.weixin.qq.com' && /^\/s(?:\/|$)/.test(url.pathname)) {
          return checkedFile(await diskFile(config,url),file)
        }
        const r = await fetcher(url,{redirect:'manual',signal:AbortSignal.timeout(90000)}).catch(() => { throw failure(502,'企微附件下载中断，请重试') })
        if (r.status >= 300 && r.status < 400 && r.headers.get('location')) {
          await r.body?.cancel()
          url = downloadUrl(new URL(r.headers.get('location')!,url).href)
          continue
        }
        if (!r.ok || !r.body || /(?:text\/html|application\/(?:json|problem\+json))/i.test(r.headers.get('content-type') || '') ||
            Number(r.headers.get('content-length') || 0) > maxBytes) {
          await r.body?.cancel()
          throw failure(422, '企微未返回附件原文件，请检查表格的文件权限')
        }
        return checkedFile(Readable.fromWeb(r.body as any),file)
      }
      throw failure(502,'企微附件地址多次跳转，请重试')
    }
  }
}
