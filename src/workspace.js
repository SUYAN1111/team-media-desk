import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { mkdir, readFile, writeFile, rename } from 'node:fs/promises'
import { openPersonal } from './personal-space.js'
import { checkedAddress } from './team-service-address.js'

const base = '/team-media-desk'
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const fail = (status,message) => Object.assign(Error(message),{status})
const stale = () => fail(409,'工作空间已切换，请重新打开工作台')
async function probe(input) {
  const url = checkedAddress(input,true)
  try {
    const response = await fetch(url+'/health/team-media-desk',{redirect:'error',signal:AbortSignal.timeout(10000)})
    const data = await response.json()
    if (response.ok && data.service==='team-media-desk' && data.ok===true)
      return {url,mode:data.auth==='invite'?'invite':'work'}
  } catch {}
  throw fail(502,'团队服务不可达，请确认地址、网络和服务器状态后重试')
}

// Only the host owner can choose a space. Every change invalidates URLs held by older windows.
export function workspaceRouter(ctx, consent, adapters, makeGateway, {readJson,json}) {
  let active, stopped = false, pending = Promise.resolve()
  function serial(fn) {
    const op = pending.then(fn)
    pending = op.catch(()=>{})
    return op
  }
  const credentials = () => ctx.get('credentials')
  const authStore = () => {
    const store = credentials()
    if (!store?.modifyRecord || !store?.readRecord) throw fail(503,'宿主凭据服务暂不可用，请重开宿主后重试')
    return store
  }
  async function closeGateway() {
    const previous = active
    active = undefined
    // A first chat action may have already captured a one-use Work sign-in request.
    if (previous) consent.resetConnections()
    previous?.gateway?.close()
    await previous?.local?.close()
  }
  async function current() {
    if (stopped) throw stale()
    if (active?.valid() && (!active.local || active.local.alive())) return active
    await closeGateway()
    const profile = ctx.get('profileContext')
    if (!profile?.dir) throw fail(503,'宿主配置尚未就绪，请稍后重试')
    const snapshot = consent.accountSnapshot()
    const user = (await snapshot?.account.user())?.id || ''
    const valid = () => !stopped && (snapshot ? snapshot.current() : !consent.accountSnapshot())
    const root = join(profile.dir,'team-media-desk',user ? hash(user) : 'local')
    const file = join(root,'workspace.json')
    let settings
    try { settings = JSON.parse(await readFile(file,'utf8')) }
    catch (err) {
      if (err.code!=='ENOENT') throw err
      const url = (await credentials()?.readRecord('team-media-desk/service-address'))?.payload?.url ||
        process.env.TEAM_MEDIA_SERVICE_URL
      settings = url ? {mode:'work',url,legacy:true} : {mode:'choose'}
    }
    if (!valid()) throw stale()
    return active = {root,file,settings,valid,scope:settings.legacy ? '' : '/w/'+randomUUID()}
  }
  const record = a => 'team-media-desk/login-'+hash([a.root,a.settings.url])
  async function save(a, settings) {
    await mkdir(a.root,{recursive:true,mode:0o700})
    await writeFile(a.file+'.tmp',JSON.stringify(settings),{mode:0o600})
    if (!a.valid()) throw stale()
    await rename(a.file+'.tmp',a.file)
    await closeGateway()
  }
  async function gateway(a) {
    if (!a.valid() || a!==active) throw stale()
    if (a.gateway) return a.gateway
    const {mode,url} = a.settings
    if (mode==='choose') throw fail(401,'请选择工作空间')
    const {personalRuntime,workAuth,signIn,...common} = adapters(mode==='work'?url:undefined)
    if (mode==='work') return a.gateway = makeGateway({
      ...common,serviceUrl:url,personalRuntime,nativeAuth:workAuth,signIn,
      serviceSettings:{
        current:()=>url,
        save:input=>serial(async()=>{
          if (active!==a) throw stale()
          const next = await probe(input)
          const changed = next.url!==url || next.mode!==mode
          if (changed) await save(a,next)
          return {url:next.url,changed}
        })
      }
    })
    if (mode==='personal') a.local = await openPersonal(join(a.root,'personal'))
    const login = a.local ? {id:'self',token:a.local.token} : (await authStore().readRecord(record(a)))?.payload
    const valid = () => active===a && a.valid()
    const nativeAuth = {
      actor:async()=>login?.token && valid() ? {id:login.id,current:valid} : null,
      ticket:async()=>login?.token,
      claim:async()=>new Set()
    }
    return a.gateway = makeGateway({
      ...common,nativeAuth,serviceUrl:a.local?.origin || url,
      personalRuntime:{...personalRuntime,identity:async()=>valid()?login?.id:null},
      skillRegistry:undefined
    })
  }
  async function control(a, body) {
    if (body) {
      if (body.scope!==a.scope) throw stale()
      const {action} = body
      if (action==='personal' || action==='choose') {
        await save(a,{mode:action,url:a.settings.url})
      } else if (action==='team') {
        const next = await probe(body.url)
        await save(a,next)
      } else if (action==='join' && a.settings.mode==='invite') {
        const store = authStore()
        const res = await fetch(a.settings.url+'/auth/join',{
          method:'POST',headers:{'content-type':'application/json'},redirect:'error',
          body:JSON.stringify({code:body.code,name:body.name}),signal:AbortSignal.timeout(15000)
        })
        const result = await res.json()
        if (!res.ok || !result.id || !result.token) throw fail(res.status>=400?res.status:502,result.error||'登录失败')
        if (!a.valid()) throw stale()
        await store.modifyRecord(record(a),async()=>({kind:'grant',payload:{id:result.id,token:result.token}}))
        await closeGateway()
      } else if (action==='logout' && a.settings.mode==='invite') {
        const token = (await authStore().readRecord(record(a)))?.payload?.token
        if (token) {
          const res = await fetch(a.settings.url+'/v1/logout',{method:'POST',redirect:'error',
            headers:{authorization:'Bearer '+token},signal:AbortSignal.timeout(10000)})
          if (!res.ok && res.status!==401) throw fail(502,'撤销会话失败，请稍后重试')
        }
        await authStore().modifyRecord(record(a),async()=>({kind:'grant',payload:{}}))
        await save(a,{mode:'choose',url:a.settings.url})
      } else if (['backup','restore'].includes(action) && a.settings.mode==='personal') {
        await gateway(a)
        a.gateway.close()
        try {
          if (action==='backup') await a.local.backup()
          else await a.local.restore(body.id)
        } finally { await closeGateway() }
      } else throw fail(400,'当前工作空间无法执行此操作')
      a = await current()
    }
    const {mode,url} = a.settings
    const result = {mode,url,scope:a.scope,cache:hash([a.root,mode,url]),tools:Boolean(ctx.get('tools')?.register && ctx.get('sandboxPolicy') && ctx.get('workspaceRegistry'))}
    if (mode==='personal') {
      try {
        await gateway(a)
        result.directory = a.local.directory
        result.backups = await a.local.list()
      } catch (error) {
        result.problem = error.status ? error.message : '个人库无法启动，请检查安装包、磁盘空间与目录权限'
      }
    }
    return result
  }
  return {
    async handler(req,res,peer) {
      try {
        if (!adapters().admit(req,peer) || req.headers['sec-fetch-site']==='cross-site' ||
            req.headers.origin && req.headers.origin!==ctx.webServer.getOrigin()) throw fail(403,'请求来源不匹配')
        if (req.url===base+'/workspace') {
          if (req.method!=='GET' && !(req.method==='POST' && req.headers['content-type']?.startsWith('application/json')))
            throw fail(405,'请求方法不适用')
          const body = req.method==='POST' ? await readJson(req) : null
          return json(res,200,await serial(async()=>control(await current(),body)))
        }
        const bridge = await serial(async()=>{
          const a = await current()
          const prefix = base+a.scope
          if (!req.url.startsWith(prefix+'/')) throw stale()
          req.url = base+req.url.slice(prefix.length)
          if (a.settings.mode!=='work' && /^\/team-media-desk\/(connect|disconnect|work-signin|service-address)/.test(req.url))
            throw fail(403,'请从工作空间入口登录')
          return gateway(a)
        })
        return bridge.handler(req,res,peer)
      } catch (error) {
        return json(res,error.status||503,{error:error.status?error.message:'工作空间暂不可用，请检查网络、安装包和数据目录后重试'})
      }
    },
    async runTool(...args) {
      const bridge = await serial(async()=>{
        const a = await current()
        if (a.settings.mode!=='work' && !args[0]?.contextId)
          throw Error('请先在工作稿中点击「在对话中讨论这篇稿」，仅在该会话使用生成的上下文编号。')
        return gateway(a)
      })
      return bridge.runTool(...args)
    },
    close() { stopped=true; return serial(closeGateway) }
  }
}
