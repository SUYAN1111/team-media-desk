import { fetchPublic, pinnedRequest } from '../src/harvest.js'
import { fetchHotBoard } from './hotspot-sources.ts'
import { searchDirectory } from './hotspot-sources-plugins.ts'
import { searchGitHub } from './search-github.ts'
import { searchWeb } from './jobs-feed.ts'

export const sourceKinds = ['board','search'] as const
const allowedHeaders = ['date','etag','retry-after','content-type']
const maxBody = 1_500_000
const maxTotal = 5_000_000
const maxPackets = 128

type Packet = { url: string, status: number, headers?: Record<string,string>, body?: string }
type Payload = { key?: string, source?: string, query?: string, credential?: string, requestedAt?: string }

export async function sourceTask(kind: string, input: Payload, request: typeof fetch, store?) {
  if (kind === 'board' && typeof input.key === 'string')
    return fetchHotBoard(input.key,request,store,input.requestedAt ? new Date(input.requestedAt) : new Date())
  if (kind !== 'search' || typeof input.query !== 'string' || !input.query.trim() || input.query.length > 150)
    throw new Error('抓取任务参数无效')
  const token=input.credential || null
  switch (input.source) {
    case 'github-repositories': return searchGitHub(request,input.query,token,'repositories')
    case 'github-code': return searchGitHub(request,input.query,token,'code')
    case 'dsh': return searchDirectory(request,input.query)
    case 'tavily': return (await searchWeb(input.query,request,token ?? '')).items
    default: throw new Error('未知搜索来源')
  }
}

function publicSourceRequest(signal: AbortSignal): typeof fetch {
  return async (url, init = {}) => {
    const deadline = init.signal ? AbortSignal.any([signal,init.signal]) : signal
    const {res} = await fetchPublic(String(url),pinnedRequest,{
      signal:deadline, method:init.method ?? 'GET', body:init.body,
      headers:Object.fromEntries(new Headers(init.headers)),redirect:init.redirect ?? 'follow'
    })
    return res
  }
}

async function responseText(res: Response) {
  if (!res.body) return ''
  const reader=res.body.getReader()
  const chunks:Uint8Array[]=[]
  let size=0
  try {
    for (;;) {
      const {value,done}=await reader.read()
      if (done) return Buffer.concat(chunks,size).toString('utf8')
      size+=value.length
      if (size>maxBody) throw new Error('抓取响应超出长度限制')
      chunks.push(value)
    }
  } finally {
    await reader.cancel().catch(()=>{})
  }
}

function packetResponse(packet: Packet) {
  if (!packet.status) throw new Error('成员网络未取得响应')
  return new Response([204,205,304].includes(packet.status) ? null : packet.body,
    {status:packet.status,headers:packet.headers})
}

/** The same adapter chooses upstream requests here and maps their response bodies again on the server. */
export async function collectSource(kind: string, input: Payload, signal: AbortSignal, request = publicSourceRequest(signal)) {
  const packets:Packet[]=[]
  let size=0, overflow=false
  const collect:typeof fetch=async (raw,init) => {
    const packet:Packet={url:String(raw),status:0}
    if (packets.length>=maxPackets) {
      overflow=true
      throw new Error('抓取响应次数超出限制')
    }
    packets.push(packet)
    const response=await request(raw,init)
    const body=await responseText(response)
    size+=Buffer.byteLength(body)
    if (size>maxTotal) {
      overflow=true
      throw new Error('抓取响应合计超出限制')
    }
    Object.assign(packet,{status:response.status,body,headers:Object.fromEntries(
      allowedHeaders.flatMap(name=>response.headers.has(name)?[[name,response.headers.get(name)]]:[]))})
    return packetResponse(packet)
  }
  await sourceTask(kind,input,collect)
  signal.throwIfAborted()
  if (overflow) throw new Error('抓取响应超出限制')
  return packets
}

export function sourcePackets(value: unknown): Packet[] | null {
  if (!Array.isArray(value) || !value.length || value.length>maxPackets) return null
  const packets:Packet[]=[]
  let size=0
  for (const item of value) {
    if (!item || typeof item.url!=='string' || item.url.length>4096 || !Number.isInteger(item.status) ||
       (item.status!==0 && (item.status<200 || item.status>599))) return null
    if (!item.status) {
      packets.push({url:item.url,status:0})
      continue
    }
    if (typeof item.body!=='string' || Buffer.byteLength(item.body)>maxBody ||
      !item.headers || typeof item.headers!=='object' || Array.isArray(item.headers) ||
      Object.entries(item.headers).some(([name,val])=>!allowedHeaders.includes(name)||typeof val!=='string'||val.length>2000)) return null
    size+=Buffer.byteLength(item.body)
    if (size>maxTotal) return null
    packets.push({url:item.url,status:item.status,headers:item.headers,body:item.body})
  }
  return packets
}

export async function replaySource(kind: string, input: Payload, raw: unknown, store?) {
  const packets=sourcePackets(raw)
  if (!packets) throw new Error('成员抓取响应无效')
  const remaining=new Set(packets)
  let missing=false
  const replay:typeof fetch=async url=>{
    const found=[...remaining].find(packet=>packet.url===String(url))
    if (!found) {
      missing=true
      throw new Error('成员抓取响应与请求不符')
    }
    remaining.delete(found)
    return packetResponse(found)
  }
  const mapped=await sourceTask(kind,input,replay,store)
  if (missing || remaining.size) throw new Error('成员抓取响应与请求不符')
  return mapped
}
