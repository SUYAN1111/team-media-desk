import React from 'react'
import { enc, request, write, waitForOperation } from './teamApi.js'
import { PostLinkDialog } from './teamPosts.jsx'

export async function downloadMakingPackage(path,method='GET') {
  const url=new URL(path,window.location.href)
  const mode=method==='POST'?'image':url.searchParams.get('mode')==='editor'?'editor':'external'
  const endpoint=url.pathname.replace(/\/(?:image-)?package$/,'')
  const accepted=await write(endpoint+'/package-prepare','POST',{mode},crypto.randomUUID())
  if (accepted.operationId) {
    const base=endpoint.slice(0,endpoint.lastIndexOf('/makings/'))
    const prepared=await waitForOperation(base,accepted.operationId)
    url.searchParams.set('prepared',prepared.prepared)
  }
  const response=await fetch(url,{method,credentials:'same-origin',cache:'no-store',referrerPolicy:'no-referrer'})
  if (!response.ok) {
    const data=await response.json().catch(()=>null)
    throw Error(data?.message||data?.error||'接管包下载失败（'+response.status+'）')
  }
  const blob=await response.blob()
  const length=response.headers.get('content-length')
  if (!blob.size || length && blob.size!==Number(length)) throw Error('接管包未完整收到，请重试')
  const href=URL.createObjectURL(blob)
  const anchor=document.createElement('a')
  anchor.href=href
  const filename=/filename\*=UTF-8''([^;]+)/i.exec(response.headers.get('content-disposition')??'')?.[1]
  anchor.download=filename?decodeURIComponent(filename):'team-media-desk.zip'
  anchor.click()
  setTimeout(()=>URL.revokeObjectURL(href),1000)
}

export function MakingLinkPrompt({base,flow,onDone}) {
  const attempt=React.useRef(null)
  async function finish() {
    const endpoint=base+'/makings/'+enc(flow.id)
    if (!attempt.current) {
      const latest=await request(endpoint)
      attempt.current={version:latest.version,key:crypto.randomUUID()}
    }
    try {
      const next=await write(endpoint+'/link-prompt-shown','POST',{version:attempt.current.version},attempt.current.key)
      onDone(next)
    } catch (error) {
      if (error.status>=400 && error.status<500) attempt.current=null
      throw error
    }
  }
  return <PostLinkDialog base={base} artifactId={flow.id} revision={flow.version} finish={finish} prompt />
}
