import { httpError } from './jobs-feed.ts'

export type RequestFn = typeof fetch

export async function getSourceResponse(request: RequestFn, url: string, accept = 'application/json', etag?: string) {
  for (let attempt = 0; ; attempt++) {
    let response: Response
    try {
      response = await request(url, {
        headers: { Accept: accept, 'User-Agent': 'TeamMediaDesk/0.2 (hotspot feed)', ...(etag ? {'If-None-Match':etag} : {}) },
        signal: AbortSignal.timeout(25000)
      })
    } catch (err) {
      if (!attempt) continue
      throw err
    }
    if (response.ok || (etag && response.status === 304)) return response
    if (response.status >= 500 && !attempt && !response.headers.get('Retry-After')) continue
    const wait = response.headers.get('Retry-After')
    const seconds = wait && (/^\d+$/.test(wait) ? Number(wait) : Math.ceil((Date.parse(wait) - Date.now()) / 1000))
    const retryAfter = seconds && seconds > 0 ? seconds : (response.status === 429 ? 3600 : undefined)
    throw Object.assign(httpError(response.status, new URL(url).hostname + ' HTTP ' + response.status), { retryAfter })
  }
}

// Finish in-flight requests before rejecting. Do not keep draining a source after an upstream failure.
export async function mapLimited<T, U>(values: T[], width: number, get: (value: T, i: number) => Promise<U>) {
  const output = new Array<U>(values.length)
  let next = 0, failure: unknown
  async function work() {
    while (!failure && next < values.length) {
      const index = next++
      try { output[index] = await get(values[index], index) } catch (error) { failure = error }
    }
  }
  await Promise.all(Array.from({ length: Math.min(width, values.length) }, work))
  if (failure) throw failure
  return output
}

export function webUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return
  try {
    const url = new URL(value)
    if (['https:', 'http:'].includes(url.protocol) && !url.username && !url.password) return url.href
  } catch {}
}

export function iso(value: unknown) {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) return null
  return new Date(value).toISOString()
}
export const utcDay = (date: Date) => date.toISOString().slice(0, 10)

const aihotResponses = new WeakMap<RequestFn, Map<string,{etag:string, content:any}>>()

export async function readJson(request: RequestFn, url: string) {
  if (!url.startsWith('https://aihot.news/')) return (await getSourceResponse(request, url)).json()
  let responses = aihotResponses.get(request)
  if (!responses) {
    responses = new Map()
    aihotResponses.set(request,responses)
  }
  const previous = responses.get(url)
  const res = await getSourceResponse(request,url,'application/json',previous?.etag)
  if (res.status === 304 && previous) return previous.content
  const content = await res.json(), etag = res.headers.get('ETag')
  responses.delete(url)
  if (etag) {
    if (responses.size >= 64) responses.delete(responses.keys().next().value!)
    responses.set(url,{etag,content})
  }
  return content
}
