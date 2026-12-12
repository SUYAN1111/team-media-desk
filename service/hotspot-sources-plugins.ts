import type { HotBoard, HotRow } from './hotspot-sources.ts'
import { iso, mapLimited, readJson, webUrl, type RequestFn } from './hotspot-sources-common.ts'

export interface DiscoveryStore { query(sql: string, args?: unknown[]): Promise<{rows: any[]}> }
const refreshSeconds = 6 * 3600
const text = (value: unknown, max = 1600) => typeof value === 'string' ? value.trim().slice(0, max) : ''
const count = (value: unknown) => Number.isSafeInteger(value) && Number(value) >= 0 ? Number(value) : null

export function feedFailure(error: any, source: string) {
  const code = error?.cause?.code || error?.code
  const timeout = ['TimeoutError', 'AbortError'].includes(error?.name) || code === 'UND_ERR_CONNECT_TIMEOUT'
  const reason = error?.statusCode === 429 ? '请求限流' : timeout ? '连接超时' :
    code === 'ENOTFOUND' ? '域名解析失败' : '暂时无法读取'
  return Object.assign(new Error(source + ' ' + reason + '，稍后重试'), {
    retryAfter: Math.max(300, Number(error?.retryAfter) || 0), cause: error
  })
}

export async function popularPlugins(request: RequestFn): Promise<HotBoard> {
  let data
  try { data = await readJson(request, 'https://cdn.dsh.so/data/npm-downloads.json') }
  catch (error) { throw feedFailure(error, 'dsh.so 近期热门') }
  const asOf = iso(data.generatedAt)
  if (!asOf || !Array.isArray(data.items)) throw new Error('近期热门来源缺少更新时间或条目')
  const seen = new Set<string>()
  const items: HotRow[] = []
  for (const row of data.items.slice(0, 100)) {
    const name = text(row.packageName, 214), url = webUrl(row.url)
    if (!name || !url || seen.has(name) || !Number.isSafeInteger(row.rank) || row.rank < 1 || count(row.week) === null) continue
    seen.add(name)
    items.push({
      id: name, packageName: name, pluginId: text(row.id), title: text(row.name, 300) || name, url,
      provider: 'DSH', source: 'dsh.so — DSH Plugin Registry', rank: row.rank,
      metric: row.week, metricLabel: '来源合计下载', totalStars: count(row.stars) ?? undefined,
      observedAt: asOf, reason: 'dsh.so 近期下载榜第 ' + row.rank + ' 名',
      metricNote: 'npm 官方 ' + (count(row.official?.week)?.toLocaleString('zh-CN') ?? '未取得') +
        ' · 镜像 ' + (count(row.mirror?.week)?.toLocaleString('zh-CN') ?? '未取得') +
        '；两者统计窗口不同' + (data.window?.start && data.window?.end
          ? '，官方窗口 ' + text(data.window.start, 10) + ' 至 ' + text(data.window.end, 10) + ' UTC' : ''),
      attribution: { name: 'dsh.so — DSH Plugin Registry', url: 'https://www.dsh.so', generatedAt: asOf }
    })
  }
  if (data.items.length && !items.length) throw new Error('近期热门来源没有可核实的条目')
  return { asOf, items: items.sort((a,b) => a.rank! - b.rank!).slice(0,30), nextRefreshSeconds: refreshSeconds,
    notice: '来源 dsh.so — DSH Plugin Registry · 最多展示来源榜前 30 项；下载为官方与镜像统计合计，窗口不同。热度不代表质量。每 6 小时检查更新。' }
}

const scenes = [
  {query:'写作', label:'写作'}, {query:'图片', label:'图片与视频'},
  {query:'搜索', label:'资料搜集'}, {query:'自动化', label:'运营自动化'}
]

async function directoryRows(request:RequestFn,query,sort='newest',limit=25) {
  const params=new URLSearchParams({source:'npm',locale:'zh',sort,per_page:String(limit),page:'1'})
  if (query) params.set('q',query)
  const data=await readJson(request,'https://dshpluginhub.dev/api/v1/plugins/search?'+params)
  if (!Array.isArray(data.items)) throw new Error('插件目录响应缺少条目')
  return data.items.slice(0,limit)
}

export async function searchDirectory(request:RequestFn,query,now=new Date()) {
  const rows=await directoryRows(request,query,'active',10)
  return rows.flatMap(row=>{
    const name=text(row.package?.name,214), url=webUrl(row.links?.detail)
    if (row.package?.source!=='npm'||!name||!url) return []
    return [{id:name,packageName:name,pluginId:text(row.id),title:text(row.name,300)||name,url,
      provider:'DSH',source:'DSH 插件目录',summary:text(row.description,500),
      discoveredAt:iso(row.timestamps?.listedAt),observedAt:now.toISOString()}]
  })
}

// Four bounded searches (at most 100 candidates / 8 HTTP attempts), no per-package npm census.
// Persist only selected cards through the existing board archive, never the candidate payloads.
export async function discoverPlugins(request: RequestFn, store?: DiscoveryStore, now = new Date()): Promise<HotBoard> {
  const day = Math.floor(now.getTime() / 86400000)
  const lanes = [{query:'', label:'目录新收录'}, ...Array.from({length:3}, (_,i) => scenes[(day+i)%scenes.length])]
  const deadline = AbortSignal.timeout(30000)
  const bounded: RequestFn = (url, init = {}) => {
    const signal = init.signal ? AbortSignal.any([init.signal, deadline]) : deadline
    signal.throwIfAborted()
    return request(url, {...init,signal})
  }
  const failures: unknown[] = []
  let succeeded = 0
  const buckets = await mapLimited(lanes, 2, async lane => {
    try {
      const rows=await directoryRows(bounded,lane.query,lane.query&&day%2?'active':'newest')
      succeeded++
      return rows.map(row => ({row,lane:lane.label}))
    } catch (error) { failures.push(error); return [] }
  })
  if (!succeeded) throw feedFailure(failures[0], '插件新发现')
  const prior = new Map<string,number>()
  if (store) {
    const {rows} = await store.query("SELECT item_id,as_of FROM desk_hot_archive WHERE board_key='dsh-discover' ORDER BY as_of DESC LIMIT 300")
    for (const row of rows) prior.set(row.item_id, new Date(row.as_of).getTime())
  }
  const candidates = new Map<string, {item:HotRow,owner:string,lane:string,seen:number,listed:number}>()
  const projects = new Set<string>()
  for (let index=0; index<25; index++) for (const bucket of buckets) {
    const entry = bucket[index]
    if (!entry) continue
    const {row,lane} = entry, name = text(row.package?.name,214), url = webUrl(row.links?.detail)
    const repository = webUrl(row.links?.repository)
    const repo = repository && new URL(repository).hostname === 'github.com' ? new URL(repository).pathname.slice(1).replace(/\.git$/,'').toLowerCase() : ''
    if (row.package?.source !== 'npm' || !name || !url || candidates.has(name) || (repo && projects.has(repo))) continue
    const listedAt = iso(row.timestamps?.listedAt), summary = text(row.description)
    const item: HotRow = {
      id:name, packageName:name, pluginId:text(row.id), title:text(row.name,300) || name, url,
      provider:'DSH', source:'DSH Plugin Hub', summary:summary || '来源尚未提供用途说明，可打开详情了解。',
      repo, version:text(row.package.version,100), totalStars:count(row.metrics?.stars) ?? undefined,
      discoveredAt:listedAt, observedAt:now.toISOString(),
      reason:lane === '目录新收录' ? '来自目录的最新收录列表；收录时间不等于发布时间' : '匹配「'+lane+'」用途，来自目录检索',
      discoveryCategory:lane
    }
    candidates.set(name,{item,owner:text(row.owner).toLowerCase() || repo.split('/')[0] || name,
      lane,seen:prior.get(name) || 0,listed:Date.parse(listedAt || '') || 0})
    if (repo) projects.add(repo)
  }
  const sorted = [...candidates.values()].sort((a,b) => a.seen-b.seen || b.listed-a.listed)
  const owners = new Map<string,number>(), chosen = new Set<string>(), items:HotRow[] = []
  // Round-robin scenes, reserve six places for low-star/unmeasured tools, at most two per author.
  function choose(lowOnly:boolean) {
    let added = true
    while (added && items.length < (lowOnly ? 6 : 20)) {
      added = false
      for (const lane of lanes) {
        const candidate = sorted.find(c => c.lane===lane.label && !chosen.has(c.item.id) &&
          (owners.get(c.owner)||0)<2 && (!lowOnly || (c.item.totalStars ?? 0)<100))
        if (!candidate) continue
        chosen.add(candidate.item.id); owners.set(candidate.owner,(owners.get(candidate.owner)||0)+1)
        items.push(candidate.item); added=true
        if (items.length >= (lowOnly ? 6 : 20)) break
      }
    }
  }
  choose(true); choose(false)
  if (buckets.some(bucket=>bucket.length) && !items.length) throw new Error('插件目录没有可展示的有效条目')
  return {asOf:now.toISOString(),items,nextRefreshSeconds:failures.length ? 1800 : refreshSeconds,
    notice:'按用途轮换发现 · 每轮最多查看 100 个候选，展示最多 20 项；优先未展示或较久未展示的项目，每位作者最多 2 项，预留低热度工具位置。'+
      (failures.length ? '部分来源暂未取得，先展示已取得的内容，30 分钟后再检查。' : '每 6 小时检查更新。')}
}
