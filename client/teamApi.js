import React from 'react'
import { watchPageRefresh } from './teamActivity.js'

export const rootPath = '/team-media-desk'
export let host = rootPath
export let api = host + '/api/v1'
export function selectSpace(scope) {
  host = rootPath + scope
  api = host + '/api/v1'
}
export const enc = encodeURIComponent

export async function request(path, opts = {}) {
  const { json, ...init } = opts
  const headers = new Headers(init.headers)
  if (json !== undefined) headers.set('Content-Type', 'application/json')
  const response = await fetch(path, {
    ...init,
    credentials: 'same-origin',
    cache: 'no-store',
    headers,
    body: json === undefined ? init.body : JSON.stringify(json)
  })
  const data = response.status === 204 ? null : await response.json().catch(() => null)
  if (!response.ok)
    throw Object.assign(
      new Error(data?.message || data?.error || (data?.code === 'DUPLICATE_ENTRY' ? '团队已有相同获取入口的素材' : '请求失败（' + response.status + '）')),
      { status: response.status, code: data?.code, field: data?.field, duplicate: data?.duplicate }
    )
  return data
}

export function useResource(url, revision, interval = 0) {
  const [state, setState] = React.useState({})
  const refresh=React.useRef(null)
  const revalidate=React.useCallback(()=>refresh.current?.('timer'),[])
  React.useEffect(() => {
    if (!url) return
    let pending=false, resume=false, allowed=false
    const controller=new AbortController()
    async function load(reason) {
      if (controller.signal.aborted || !allowed) return
      if (pending) {
        if (reason==='resume') resume=true
        return
      }
      pending=true
      try {
        const headers=reason==='timer'?{'x-desk-refresh':'timer'}:undefined
        const value=await request(url,{signal:controller.signal,headers})
        if (!controller.signal.aborted) setState({url,value})
      } catch (error) {
        if (!controller.signal.aborted) setState({url,error:error.message,status:error.status})
      } finally {
        pending=false
        if (resume) {resume=false;void load('resume')}
      }
    }
    const stop=watchPageRefresh(reason=>{allowed=true;void load(reason)},interval,active=>{allowed=active})
    refresh.current=load
    return ()=>{
      refresh.current=null
      controller.abort()
      stop()
    }
  }, [url, revision, interval])
  return {...(state.url===url&&url?state:{}),revalidate}
}

export function useOperation() {
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState('')
  const lock = React.useRef(false)
  async function run(fn) {
    if (lock.current) return
    lock.current = true
    setBusy(true)
    setError('')
    try {
      await fn()
    } catch (e) {
      setError(e.message || String(e))
    } finally {
      setBusy(false)
      lock.current = false
    }
  }
  return { busy, error, run, clear: () => setError('') }
}

export function write(path, method, json, key) {
  return request(path, { method, json, headers: key ? { 'Idempotency-Key': key } : {} })
}

export function useRetriedWrite() {
  const attempt = React.useRef(null)
  const op = useOperation()
  async function send(path, method, payload) {
    const signature = JSON.stringify([path, method, payload])
    if (attempt.current?.signature !== signature) attempt.current = { signature, key: crypto.randomUUID() }
    try {
      const result = await write(path, method, payload, attempt.current.key)
      attempt.current = null
      return result
    } catch (error) {
      if (error.status >= 400 && error.status < 500) attempt.current = null
      throw error
    }
  }
  return { ...op, send }
}

const terminalOperationStatuses = new Set(['done', 'failed', 'cancelled'])

async function pollOperation(path,signal,onFinish) {
  for (;;) {
    const result=await request(path,{signal})
    if (terminalOperationStatuses.has(result.status)) {
      onFinish?.(result)
      if (result.status!=='done') throw new Error(result.problem||'操作未完成')
      return result.result
    }
    await new Promise((resolve,reject)=>{
      function abort() {clearTimeout(timer);reject(signal.reason)}
      const timer=setTimeout(()=>{signal.removeEventListener('abort',abort);resolve()},2000)
      signal.addEventListener('abort',abort,{once:true})
      if (signal.aborted) abort()
    })
  }
}

export function waitForOperation(base,id) {
  return pollOperation(base+'/operations/'+enc(id),AbortSignal.timeout(240000))
}

export function useLongOperation(url, body) {
  const [state, setState] = React.useState({ status: 'idle' })
  const active = React.useRef(null)
  const pending = React.useRef(null)
  React.useEffect(() => () => active.current?.abort(), [])

  async function run(path = url, payload = body) {
    if (active.current) return
    if (!path) throw new Error('缺少操作地址')
    const controller = new AbortController()
    const signal = controller.signal
    active.current = controller
    const signature = path + '\n' + JSON.stringify(payload ?? {})
    if (pending.current?.signature !== signature)
      pending.current = { signature, key: crypto.randomUUID() }
    const attempt = pending.current
    setState({ status: 'running' })
    try {
      if (!attempt.path) {
        const { operationId } = await request(path, {
          method: 'POST', json: payload, headers: { 'Idempotency-Key': attempt.key }, signal
        })
        const team = /^(.+\/teams\/[^/]+)/.exec(path)?.[1]
        if (!team || !operationId) throw new Error('操作登记响应无效')
        attempt.path = team + '/operations/' + enc(operationId)
      }
      return await pollOperation(attempt.path,signal,result=>{
        pending.current = null
        setState(result)
      })
    } catch (error) {
      if (error.status >= 400 && error.status < 500) pending.current = null
      if (!signal.aborted && error.status)
        setState({ status: pending.current ? 'interrupted' : 'failed', problem: error.message })
      else if (!signal.aborted && pending.current)
        setState({ status: 'interrupted', problem: error.message })
      throw error
    } finally {
      active.current = null
    }
  }

  async function cancel() {
    if (!pending.current?.path) return
    await write(pending.current.path + '/cancel', 'POST', {}, crypto.randomUUID())
    if (!active.current) {
      pending.current = null
      setState({ status: 'cancelled', problem: '操作已取消' })
    }
  }
  return { ...state, busy: state.status === 'running', run, cancel }
}

export function safeUrl(value) {
  try {
    const url = new URL(value)
    return ['http:', 'https:'].includes(url.protocol) ? url.href : null
  } catch {
    return null
  }
}

export function day(value, zone = 'Asia/Shanghai') {
  if (!value || Number.isNaN(new Date(value).getTime())) return ''
  return new Intl.DateTimeFormat('sv-SE', {
    timeZone: zone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(new Date(value))
}

export function tagsFrom(input) {
  return [
    ...new Set(
      input
        .split(/[,，\n]/)
        .map((v) => v.trim())
        .filter(Boolean)
    )
  ]
}

const uploadEvent='team-media-upload-progress'

export function UploadProgress() {
  const [uploads,setUploads]=React.useState({})
  React.useEffect(()=>{
    const update=({detail})=>setUploads(previous=>{
      const next={...previous}
      if (detail.done) delete next[detail.key]
      else next[detail.key]=detail
      return next
    })
    window.addEventListener(uploadEvent,update)
    return ()=>window.removeEventListener(uploadEvent,update)
  },[])
  const pending=Object.values(uploads)
  if (!pending.length) return null
  return React.createElement('div',{className:'tm-shell-notices'},
    pending.map(({key,name,total,loaded,checking})=>React.createElement('div',
      {key,className:'md-toast',role:'status'},
      React.createElement('span',null,checking?'正在校验 '+name:'正在上传 '+name),
      React.createElement('progress',{value:loaded,max:Math.max(1,total),'aria-label':'上传进度'}))))
}

function transfer(url,method,body,headers,progress) {
  return new Promise((resolve,reject)=>{
    const xhr=new XMLHttpRequest()
    xhr.open(method,url)
    xhr.timeout=10*60*1000
    for (const [name,value] of Object.entries(headers)) xhr.setRequestHeader(name,value)
    xhr.upload.onprogress=event=>progress(event.loaded)
    xhr.onload=()=>{
      if (xhr.status>=200&&xhr.status<300) return resolve(xhr)
      let data
      try {data=JSON.parse(xhr.responseText)} catch {}
      reject(Object.assign(new Error(data?.message||data?.error||'上传失败（'+xhr.status+'）'),{status:xhr.status}))
    }
    xhr.ontimeout=xhr.onerror=xhr.onabort=()=>reject(new Error('上传连接中断，请重试'))
    xhr.send(body)
  })
}

async function retryUpload(send,retryable) {
  for (let attempt=0;;attempt++) {
    try {return await send(attempt)}
    catch (error) {
      if (attempt>=2||!retryable(error)) throw error
    }
  }
}

const interrupted=error=>!error.status||[408,429].includes(error.status)||error.status>=500

export async function uploadFile(base,file) {
  const root=base+'/files/uploads', key=crypto.randomUUID()
  const payload={name:file.name,size:file.size,type:file.type||'application/octet-stream'}
  const prepare=()=>write(root,'POST',payload,key)
  const progress=(loaded,checking=false,done=false)=>window.dispatchEvent(new CustomEvent(uploadEvent,
    {detail:{key,name:file.name,total:file.size,loaded,checking,done}}))
  let id, finishing=false
  progress(0)
  try {
    let registration=await retryUpload(prepare,interrupted)
    if (registration.mode==='local') {
      const xhr=await transfer(base+'/files?name='+enc(file.name),'POST',file,
        {'Content-Type':'application/octet-stream','X-File-Type':payload.type},progress)
      return JSON.parse(xhr.responseText)
    }
    if (registration.mode==='ready') return registration.file
    id=registration.id
    const parts=[]
    async function put(piece,index) {
      return retryUpload(async attempt=>{
        if (attempt) registration=await prepare()
        const part=index===undefined?registration:registration.parts[index]
        return transfer(part.url,'PUT',piece,registration.headers,
          loaded=>progress((part.start??0)+loaded))
      },error=>interrupted(error)||error.status===403)
    }
    if (registration.mode==='put') await put(file)
    else {
      for (let index=0;index<registration.parts.length;index++) {
        const {number,start,end}=registration.parts[index]
        const xhr=await put(file.slice(start,end),index)
        const etag=xhr.getResponseHeader('ETag')
        if (!etag) throw new Error('对象存储没有返回分片 ETag，请检查 CORS 设置')
        parts.push({number,etag})
      }
    }
    finishing=true
    progress(file.size,true)
    return await retryUpload(()=>write(root+'/'+enc(id)+'/complete','POST',{parts}),interrupted)
  } catch (error) {
    if (id&&(!finishing||!interrupted(error)))
      await write(root+'/'+enc(id)+'/abort','POST',{}).catch(()=>{})
    throw error
  } finally {progress(file.size,false,true)}
}
