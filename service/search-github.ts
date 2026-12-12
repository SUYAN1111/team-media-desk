import { webUrl, iso, type RequestFn } from './hotspot-sources-common.ts'

const root='https://api.github.com/search/'
const clip=(input,max)=>typeof input==='string'?input.trim().slice(0,max):''
const publicResult=row=>row?.private===false&&(!row.visibility||row.visibility==='public')

export async function searchGitHub(request: RequestFn, query:string, token:string|null, kind:'repositories'|'code') {
  const code=kind==='code'
  const filters=code?'filename:SKILL.md '+query:query
  const params=new URLSearchParams({q:filters+' is:public',per_page:'10',...(!code&&{sort:'updated'})})
  const response=await request(root+kind+'?'+params,{
    headers:{Accept:'application/vnd.github+json','User-Agent':'TeamMediaDesk/0.2',
      'X-GitHub-Api-Version':'2026-03-10',...(token&&{Authorization:'Bearer '+token})},
    redirect:'error',signal:AbortSignal.timeout(20000)
  })
  if (response.status===403||response.status===429) throw new Error('GitHub 搜索限流')
  if (!response.ok) throw new Error('GitHub 搜索暂不可用')
  const data=await response.json()
  if (!Array.isArray(data.items)) throw new Error('GitHub 搜索响应缺少条目')
  return data.items.slice(0,10).flatMap(row=>{
    const repo=code?row.repository:row
    const fullName=clip(repo?.full_name,220), path=clip(row.path,250)
    const url=webUrl(row.html_url)
    if (!publicResult(repo)||!fullName||!url||new URL(url).hostname!=='github.com'||code&&row.name!=='SKILL.md') return []
    return [{id:code?fullName+'/'+path:fullName,url,repo:fullName,
      title:code?fullName+' · '+path:fullName,summary:clip(repo.description,500),
      source:code?'GitHub · 技能文件':'GitHub · 项目',provider:'GitHub',publishedAt:code?null:iso(row.created_at)}]
  })
}
