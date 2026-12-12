import { assertPublicUrl, fetchPublic, harvestText, pinnedRequest, PublicUrlRefused } from '../src/harvest.js'
import { memberSourceNode } from './personal-model.ts'
import { capabilitySetting } from './team-settings.ts'

type Source = { text: string, title: string | null, url: string, readBy: 'server' | 'member' | '', readByMemberId?: string, refused?: true }
const maxExcerpt = 16000
const normalize = (value: string | null) => (value ?? '').replace(/\s+/g, ' ').trim()

export function classifyHarvestError(error: unknown, signal?: AbortSignal) {
  signal?.throwIfAborted()
  return error instanceof PublicUrlRefused ? 'refused' : 'failed'
}

function validText(data: { text?: string, title?: string | null }) {
  return typeof data.text === 'string' && normalize(data.text) !== '' && normalize(data.text) !== normalize(data.title ?? null)
}

const inflight = new WeakMap<object, Map<string,{read:Promise<Source>,control:AbortController,waiters:number}>>()
export function readSource(pool,actor,url: string, options) {
  if (!pool) return readFromSource(pool,actor,url,options)
  if (!inflight.has(pool)) inflight.set(pool,new Map())
  const pending=inflight.get(pool)!
  const key=JSON.stringify([actor.teamId,actor.id,url,options.maxChars])
  const signal=options.signal
  signal?.throwIfAborted()
  let entry=pending.get(key)
  if (!entry || entry.control.signal.aborted) {
    const control=new AbortController()
    const read=readFromSource(pool,actor,url,{...options,signal:AbortSignal.any([control.signal,AbortSignal.timeout(70000)])})
    entry={read,control,waiters:0}
    pending.set(key,entry)
    const clear=()=>{if (pending.get(key)===entry) pending.delete(key)}
    read.then(clear,clear)
  }
  entry.waiters++
  const source=entry
  return new Promise<Source>((resolve,reject)=>{
    const release=()=>{
      signal?.removeEventListener('abort',stop)
      if (--source.waiters===0) source.control.abort()
    }
    const stop=()=>{release();reject(signal.reason)}
    signal?.addEventListener('abort',stop,{once:true})
    source.read.then(value=>{if (!signal?.aborted) {release();resolve(value)}},
      error=>{if (!signal?.aborted) {release();reject(error)}})
  })
}

/** Read in the initiating Work first, then use exactly one server attempt. */
async function readFromSource(pool, actor, url: string, {
  signal,
  maxChars = maxExcerpt,
  fetchImpl = pinnedRequest,
  resolver = undefined,
  memberFetch = async () => (await capabilitySetting(pool, actor.teamId, 'memberFetch')).value.enabled,
  findNode = () => memberSourceNode(pool, actor, 'fetch', signal)
}) : Promise<Source> {
  const empty: Source = { text: '', title: null, url, readBy: '' }
  const size = Math.max(0, Math.min(maxExcerpt, maxChars))
  const excerpt = (data, readBy: Source['readBy']): Source =>
    ({text:data.text.slice(0,size),title:data.title??null,url:data.url??url,readBy,
      ...(readBy==='member' && {readByMemberId:actor.id})})
  try { await assertPublicUrl(url,{signal,resolver}) }
  catch (error) {
    if (classifyHarvestError(error,signal)==='refused') return {...empty,refused:true}
  }
  if (size>0 && await memberFetch()) {
    try {
      const node=await findNode()
      if (node?.capabilities.fetch) {
        const data=await node.call('fetch',{url,maxChars:size},signal)
        if (!data.refused && typeof data.url==='string' && data.url.length<=4096 &&
          typeof data.text==='string' && data.text.length<=maxExcerpt && validText(data)) {
          const verified=await assertPublicUrl(data.url,{signal,resolver})
          return excerpt({...data,url:verified.href},'member')
        }
      }
    } catch (error) { signal.throwIfAborted() }
  }
  try {
    const data=await harvestText(url,fetchImpl,{signal,resolver})
    if (validText(data)) return excerpt(data,'server')
    return {...empty,title:data.title}
  } catch (error) {
    return classifyHarvestError(error,signal)==='refused' ? {...empty,refused:true} : empty
  }
}

export async function fetchPlainText(url: string, {
  maxBytes = 200 * 1024, signal = undefined, fetchImpl = pinnedRequest, resolver = undefined
} = {}) {
  const { res, url: finalUrl } = await fetchPublic(url, fetchImpl, {
    resolver, signal, maxRedirects: 3, headers: { accept: 'text/plain,text/markdown,text/*' }
  })
  if (!res.ok || !/^text\//i.test(res.headers.get('content-type') ?? '') || !res.body) {
    await res.body?.cancel().catch(() => {})
    throw new Error('原文未读取')
  }
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let length = 0
  let truncated = false
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      const allowed = value.subarray(0, maxBytes - length)
      chunks.push(allowed)
      length += allowed.length
      if (allowed.length !== value.length) {
        truncated = true
        break
      }
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
  return { text: new TextDecoder().decode(Buffer.concat(chunks, length)), url: finalUrl.toString(), truncated }
}
