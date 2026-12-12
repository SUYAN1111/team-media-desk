// 抓取网页和个人主页的公开信息。只读公开 HTML，不登录，也不绕过平台限制。
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { compose, Readable } from 'node:stream'
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib'
import { tr } from './i18n.js'

const MAX_BYTES = 1_500_000
const TIMEOUT_MS = 8000
const MAX_REDIRECTS = 4

function isPrivateAddress(address) {
  if (address === '::1' || address === '::') return true
  const lower = address.toLowerCase()
  if (lower.startsWith('fe80') || lower.startsWith('fc') || lower.startsWith('fd')) return true
  let v4 = lower.startsWith('::ffff:') ? lower.slice(7) : lower
  // URL 解析器会把 ::ffff:127.0.0.1 规范化成 ::ffff:7f00:1
  const mapped = /^([\da-f]{1,4}):([\da-f]{1,4})$/.exec(v4)
  if (mapped) {
    const high = parseInt(mapped[1], 16)
    const low = parseInt(mapped[2], 16)
    v4 = `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`
  }
  if (isIP(v4) !== 4) return false
  const [a, b] = v4.split('.').map(Number)
  return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
}

export class PublicUrlRefused extends Error {
  constructor(message) {
    super(message)
    this.statusCode = 400
  }
}

async function resolvePublicUrl(raw, resolver, signal) {
  signal?.throwIfAborted()
  let url
  try { url = new URL(raw) }
  catch { throw new PublicUrlRefused(tr('只接受普通公开网页')) }
  if (!['http:', 'https:'].includes(url.protocol)) throw new PublicUrlRefused(tr('只支持 http 和 https 链接'))
  if (url.username || url.password || (url.port && !['80', '443'].includes(url.port)))
    throw new PublicUrlRefused(tr('只接受普通公开网页'))
  const host = url.hostname.replace(/^\[|\]$/g, '')
  const hostName = host.replace(/\.$/, '')
  if (hostName === 'localhost' || hostName.endsWith('.localhost') || hostName.endsWith('.local'))
    throw new PublicUrlRefused(tr('不能抓取本机地址'))
  const family = isIP(host)
  const records = family ? [{ address: host, family }] : await resolver(host, { all: true })
  signal?.throwIfAborted()
  if (!records.length) throw new Error(tr('无法解析网页地址'))
  for (const { address, family } of records) {
    if (family !== isIP(address) || !family || isPrivateAddress(address) ||
        (family === 6 && (!/^[23]/i.test(address) || /^2001:db8:/i.test(address))) ||
        (family === 4 && (Number(address.split('.')[0]) >= 224 ||
          /^(192\.0\.0\.|192\.0\.2\.|198\.(18|19|51)\.|203\.0\.113\.)/.test(address))))
      throw new PublicUrlRefused(tr('不能抓取内网地址'))
  }
  return { url, addresses: records }
}

/** 检查所有解析结果。发生网络解析错误时，由调用方决定是否尝试成员端。 */
export async function assertPublicUrl(raw, { resolver = lookup, signal } = {}) {
  return (await resolvePublicUrl(raw, resolver, signal)).url
}

/** 单跳直连。保留原域名用于 Host 和 TLS，将实际连接绑定到本次已校验的地址。 */
export async function pinnedRequest(raw, { headers, method = 'GET', body, signal, resolver = lookup, transport } = {}) {
  const {url,addresses}=await resolvePublicUrl(raw,resolver,signal)
  const request=transport??(url.protocol==='https:'?httpsRequest:httpRequest)
  const send=address=>new Promise((resolve,reject)=>{
    const requestHeaders=new Headers(headers)
    if (!requestHeaders.has('accept-encoding')) requestHeaders.set('accept-encoding','gzip, deflate, br')
    const req = request(url, {
      agent: false, headers:Object.fromEntries(requestHeaders), method, signal, autoSelectFamily: false, family: address.family,
      lookup: (_host, options, callback) => options?.all
        ? callback(null, [address])
        : callback(null, address.address, address.family)
    }, message => {
      const resultHeaders = new Headers()
      for (const [key, value] of Object.entries(message.headers)) {
        if (value) resultHeaders.set(key, Array.isArray(value) ? value.join(',') : value)
      }
      const status = message.statusCode || 502
      if (status >= 300 || status === 204 || status === 205) {
        message.destroy()
        resolve(new Response(null, { status, headers: resultHeaders }))
      } else {
        const encoding=(resultHeaders.get('content-encoding')??'').toLowerCase()
        const decoder=encoding==='gzip'?createGunzip():encoding==='br'?createBrotliDecompress():
          encoding==='deflate'?createInflate():null
        if (decoder) {
          resultHeaders.delete('content-encoding')
          resultHeaders.delete('content-length')
        }
        resolve(new Response(Readable.toWeb(decoder?compose(message,decoder):message), {status,headers:resultHeaders}))
      }
    })
    req.once('socket',socket=>{
      if (!socket.connecting) return
      const timer=setTimeout(()=>req.destroy(Object.assign(Error('公网连接超时'),{code:'UND_ERR_CONNECT_TIMEOUT'})),2200)
      timer.unref()
      const clear=()=>clearTimeout(timer)
      socket.once(url.protocol==='https:'?'secureConnect':'connect',clear)
      req.once('close',clear)
    })
    req.on('error',reject)
    req.end(body)
  })
  const retryable=new Set(['UND_ERR_CONNECT_TIMEOUT','ENETUNREACH','EHOSTUNREACH','ECONNREFUSED','ECONNRESET','ETIMEDOUT'])
  for (let index=0;index<addresses.length;index++) {
    try {return await send(addresses[index])}
    catch (error) {
      if (method!=='GET'||signal?.aborted||index===addresses.length-1||!retryable.has(error.code)) throw error
    }
  }
}

function decodeEntities(text) {
  const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }
  return text
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([\da-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&([a-z]+);/gi, (all, name) => named[name.toLowerCase()] ?? all)
    .trim()
}

function meta(html, names) {
  for (const name of names) {
    const a = new RegExp(`<meta[^>]+(?:property|name)=["']${name}["'][^>]*content=["']([^"']*)["']`, 'i').exec(html)
    if (a?.[1]) return decodeEntities(a[1])
    const b = new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]*(?:property|name)=["']${name}["']`, 'i').exec(html)
    if (b?.[1]) return decodeEntities(b[1])
  }
  return null
}

function followerHint(text) {
  const m = /([\d.,]+)\s*(万|千|k|K|m|M)?\s*(?:粉丝|关注者|followers)/.exec(text) ?? /(?:粉丝|followers)[^\d]{0,6}([\d.,]+)\s*(万|千|k|K|m|M)?/.exec(text)
  if (!m) return null
  const unit = { 万: 1e4, 千: 1e3, k: 1e3, K: 1e3, m: 1e6, M: 1e6 }[m[2]] ?? 1
  const value = Number(m[1].replace(/,/g, '')) * unit
  return Number.isFinite(value) ? Math.round(value) : null
}

export async function fetchPublic(raw, fetchImpl, { signal, resolver = lookup, maxRedirects = MAX_REDIRECTS, headers = {}, method = 'GET', body, redirect = 'follow' } = {}) {
  let current = raw
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const hopTimeout = AbortSignal.timeout(TIMEOUT_MS)
    const deadline = signal ? AbortSignal.any([signal, hopTimeout]) : hopTimeout
    const url = await assertPublicUrl(current, { resolver, signal: deadline })
    const res = await fetchImpl(url, {
      redirect: 'manual', method, body, signal: deadline, resolver,
      headers: { 'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130 Safari/537.36', accept: 'text/html,application/xhtml+xml', 'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8', ...headers },
    })
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
      await res.body?.cancel().catch(() => {})
      if (redirect === 'manual') return { res, url }
      const next = new URL(res.headers.get('location'), url)
      const sensitive = new Headers(headers).has('authorization') || method !== 'GET'
      if (redirect === 'error' || sensitive && next.origin !== url.origin)
        throw new PublicUrlRefused(tr('只接受普通公开网页'))
      current = next.href
      continue
    }
    return { res, url }
  }
  throw new Error(tr('跳转次数过多'))
}

async function readHtml(raw, fetchImpl, options) {
  const { res, url } = await fetchPublic(raw, fetchImpl, options)
  if (!res.ok) throw new Error(tr('页面返回 {status}，可能需要登录或被平台拦截', { status: res.status }))
  const type = res.headers.get('content-type') || ''
  if (!/html|xml/i.test(type)) throw new Error(tr('这不是网页（{type}）', { type: type || tr('未知类型') }))
  if (!res.body) return { html: '', url }
  const reader = res.body.getReader()
  const chunks = []
  let size = 0
  try {
    while (size < MAX_BYTES) {
      const { done, value } = await reader.read()
      if (done) break
      const bounded = value.subarray(0, MAX_BYTES - size)
      chunks.push(bounded)
      size += bounded.length
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
  return { html: Buffer.concat(chunks).toString('utf8'), url }
}

/**
 * 抓一个公开页面的正文，用来提炼风格。
 * @param {string} raw - 页面地址。
 * @param {typeof fetch} [fetchImpl] - 便于测试替换。
 * @returns {Promise<{url: string, title: string|null, text: string}>} 页面文字。
 */
export async function harvestText(raw, fetchImpl = fetch, options) {
  const { html, url } = await readHtml(raw, fetchImpl, options)
  return articleText(html, url)
}

function articleText(html, url) {
  const title = meta(html, ['og:title']) ?? decodeEntities(/<title[^>]*>([^<]*)<\/title>/i.exec(html)?.[1] ?? '')
  const body = html
    .replace(/<(head|script|style|noscript|svg|nav|footer|header|aside)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<\/(p|div|li|h[1-6]|br|section|article)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
  const text = decodeEntities(body).split('\n').map(line => line.replace(/\s+/g, ' ').trim()).filter(line => line.length > 8).join('\n')
  return { url: url.toString(), title: title || null, text }
}

/**
 * 读取一个公开页面的标题、简介、封面和可见的粉丝数。
 * @param {string} raw - 页面地址。
 * @param {typeof fetch} [fetchImpl] - 便于测试替换。
 * @returns {Promise<{url: string, title: string|null, description: string|null, image: string|null, siteName: string|null, followers: number|null}>} 页面信息。
 */
export async function harvest(raw, fetchImpl = fetch) {
  const { html, url } = await readHtml(raw, fetchImpl)
  return pageMetadata(html, url)
}

function pageMetadata(html, url) {
  const title = meta(html, ['og:title', 'twitter:title']) ?? decodeEntities(/<title[^>]*>([^<]*)<\/title>/i.exec(html)?.[1] ?? '')
  const description = meta(html, ['og:description', 'description', 'twitter:description'])
  let image = meta(html, ['og:image', 'twitter:image', 'og:image:url'])
  if (image) {
    try {
      image = new URL(image, url).toString()
      if (!/^https?:/.test(image)) image = null
    } catch {
      image = null
    }
  }
  const siteName = meta(html, ['og:site_name']) ?? url.hostname.replace(/^www\./, '')
  return { url: url.toString(), title: title || null, description, image, siteName, followers: followerHint(`${description ?? ''} ${html.slice(0, 200000).replace(/<[^>]+>/g, ' ')}`) }
}

// The original page may supply only a calendar date. Keep that precision instead of inventing a timezone.
function publicationDate(value) {
  if (typeof value !== 'string') return null
  const text = value.trim()
  const match = /^(\d{4}-\d\d-\d\d)(?:[T ]\d\d:\d\d(?::\d\d(?:\.\d+)?)?(Z|[+-]\d\d:?\d\d)?)?$/i.exec(text)
  if (!match || !Number.isFinite(Date.parse(match[1])) ||
      new Date(match[1]).toISOString().slice(0, 10) !== match[1]) return null
  if (!match[2]) return text === match[1] || Number.isFinite(Date.parse(text + 'Z')) ? match[1] : null
  const time = Date.parse(text)
  return Number.isFinite(time) ? new Date(time).toISOString() : null
}

function originalPublication(html, url) {
  const declared = publicationDate(meta(html, ['article:published_time']))
  if (declared) return declared
  const dates = new Set()
  for (const match of html.matchAll(/<script\b[^>]*\btype\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script\s*>/gi)) {
    let records
    try { records = JSON.parse(match[1]) } catch { continue }
    for (const root of [records].flat()) {
      for (const entry of [root, ...(Array.isArray(root?.['@graph']) ? root['@graph'] : [])]) {
        if (![entry?.['@type']].flat().some(type => ['Article', 'NewsArticle', 'BlogPosting', 'TechArticle'].includes(type))) continue
        const page = entry.mainEntityOfPage?.['@id'] || entry.mainEntityOfPage || entry.url
        if (typeof page === 'string') {
          try {
            const from = new URL(page, url)
            if (from.origin !== url.origin || from.pathname.replace(/\/$/, '') !== url.pathname.replace(/\/$/, '')) continue
          } catch { continue }
        }
        const date = publicationDate(entry.datePublished)
        if (date) dates.add(date)
      }
    }
  }
  return dates.size === 1 ? [...dates][0] : null
}

export async function harvestPreview(raw, fetchImpl = fetch) {
  const { html, url } = await readHtml(raw, fetchImpl)
  return { ...pageMetadata(html, url), requestedUrl: raw, publishedAt: originalPublication(html, url),
    excerpt: articleText(html, url).text.slice(0, 500) }
}
