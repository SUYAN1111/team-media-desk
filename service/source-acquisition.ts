import { assertPublicUrl } from '../src/harvest.js'
import { memberSourceNode } from './personal-model.ts'
import { mapLimited, iso } from './hotspot-sources-common.ts'
import { replaySource } from './work-source-tasks.ts'

export type Acquisition = { via:'member'|'server', teamId?:string, memberId?:string }
export function visibleAcquisition(value: Acquisition | null, teamId: string) {
  if (!value) return undefined
  return {via:value.via,...(value.teamId===teamId && value.memberId && {memberId:value.memberId})}
}

export async function acquireSource(pool,actor,kind,input,{fallback,validate,signal,store=undefined,memberPending=undefined}) {
  const checked = async raw => {
    const value=await validate(raw)
    if (input.credential && JSON.stringify(value).includes(JSON.stringify(input.credential).slice(1,-1)))
      throw new Error('来源响应包含搜索凭据')
    return value
  }
  if (actor) {
    try {
      const node=await memberSourceNode(pool,actor,'sources',signal)
      if (node) {
        const capture=await node.call(kind,input,signal)
        memberPending?.()
        const value=await checked(await replaySource(kind,input,capture.packets,store))
        return {value,acquisition:{via:'member',teamId:actor.teamId,memberId:actor.id} as Acquisition}
      }
    } catch (error) {
      signal.throwIfAborted()
      if (!error?.offline && error?.code!=='MODEL_CONFIG') memberPending?.()
    }
  }
  const value=await checked(await fallback())
  return {value,acquisition:{via:'server'} as Acquisition}
}

const required={id:500,title:1500,provider:100,source:250}
const strings={summary:6000,metricLabel:200,repo:220,version:120,storyId:160,pluginId:250,packageName:250,
  reason:1500,metricNote:1500,discoveryCategory:80}
const dates=['publishedAt','latestAt','reportedAt','discoveredAt','observedAt','windowStart','windowEnd','fetchedAt']
const numbers=['rank','metric','score','comments','change','totalStars','previousDownloads','currentDownloads']
const links=['url','eventUrl','image','discussionUrl','canonical']
const malformed=()=>new Error('抓取来源的条目结构无效')

export async function checkedItems(items,{max=1000,signal,resolver=undefined,provider=undefined}={}) {
  if (!Array.isArray(items)||items.length>max) throw malformed()
  const addresses = new Map<string, Promise<URL>>()
  const address=(url: string)=>{
    if (!addresses.has(url)) addresses.set(url,assertPublicUrl(url,{signal,resolver}))
    return addresses.get(url)!
  }
  const seen=new Set<string>(), urls=new Set<string>()
  const checked=await mapLimited(items,12,async item=>{
    const row:Record<string,any>={}
    if (!item||typeof item!=='object'||provider&&item.provider!==provider) throw malformed()
    for (const [field,max] of Object.entries(required)) {
      const value=item[field]
      if (typeof value!=='string'||!value.trim()||value.length>max) throw malformed()
      row[field]=value.trim()
    }
    for (const [field,max] of Object.entries(strings)) {
      const value=item[field]
      if (value==null) continue
      if (typeof value!=='string'||value.length>max) throw malformed()
      row[field]=value
    }
    for (const field of dates) {
      const value=item[field]
      if (value===undefined) continue
      row[field]=iso(value)
    }
    for (const field of numbers) {
      const value=item[field]
      if (value===undefined) continue
      if (value!==null&&(!Number.isFinite(value)||Math.abs(value)>Number.MAX_SAFE_INTEGER)) throw malformed()
      row[field]=value
    }
    for (const field of links) {
      const value=item[field]
      if (field!=='url' && value==null) continue
      if (typeof value!=='string'||value.length>4096) throw malformed()
      row[field]=(await address(value)).href
    }
    if (item.attribution) {
      const {name,url,generatedAt}=item.attribution
      if (typeof name==='string' && name.length<=250)
        row.attribution={name,...(typeof url==='string' && url.length<=4096 && {url:(await address(url)).href}),
          ...(iso(generatedAt) && {generatedAt:iso(generatedAt)})}
    }
    for (const field of ['firstParty','selected']) if (typeof item[field]==='boolean') row[field]=item[field]
    return row
  })
  return checked.filter(item=>{
    const url=new URL(item.url)
    url.hash=''
    if (seen.has(item.id)||urls.has(url.href)) return false
    seen.add(item.id)
    urls.add(url.href)
    return true
  })
}

const boardProviders={aihot:'AIHOT','aihot-news':'AIHOT','github-day':'GitHub','github-week':'GitHub',
  'dsh-stars':'DSH','dsh-popular':'DSH','dsh-discover':'DSH',hn:'Hacker News'}
export async function checkedBoard(key: string,snapshot,options) {
  const asOf=iso(snapshot?.asOf)
  if (!asOf || Date.parse(asOf)>Date.now()+5*60_000 ||
      snapshot.notice!==undefined&&(typeof snapshot.notice!=='string'||snapshot.notice.length>1500) ||
      snapshot.nextRefreshSeconds!==undefined&&(!Number.isSafeInteger(snapshot.nextRefreshSeconds)||
        snapshot.nextRefreshSeconds<1||snapshot.nextRefreshSeconds>86400)) throw malformed()
  const items=await checkedItems(snapshot.items,{...options,provider:options.provider ?? boardProviders[key]})
  return {asOf,items,notice:snapshot.notice,nextRefreshSeconds:snapshot.nextRefreshSeconds,
    verifiedTotal:Number.isSafeInteger(snapshot.verifiedTotal)&&snapshot.verifiedTotal===items.length ? snapshot.verifiedTotal : undefined}
}

export const fixtureSourceResolver=async()=>[{address:'8.8.8.8',family:4}]
