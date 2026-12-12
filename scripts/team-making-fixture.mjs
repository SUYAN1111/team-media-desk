import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { setTimeout as pause } from 'node:timers/promises'
import { startWorkNode } from '../src/work-model-node.js'

export const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jmZ0AAAAASUVORK5CYII=','base64')
export const copyPlan=overrides=>({title:'文章开头先给结论',coverText:'封面',outline:['开场','做法'],facts:[],rulesApplied:[],
  promptVariables:{},length:400,...overrides})
export const imagePlan=overrides=>({scene:'暖色灯下桌面',prompt:'A desk in warm light',promptEn:'A desk in warm light',
  negative:'禁止品牌水印',overlayText:['开工了'],size:'1024x1024',references:[],...overrides})
export const slide=overrides=>({title:'第 1 页',bullets:['开头先说结论'],layout:'',assets:[],notes:'讲到取舍',...overrides})
export const shot=overrides=>({visual:'实景开头',voiceover:'说结论',seconds:5,source:'实拍',assets:[],...overrides})

export function makingApi(demo,user) {
  const token=demo.tokens.find(row=>row.id===user).token
  const root='/v1/teams/'+encodeURIComponent(demo.teamId??'demo')
  async function call(method,path,payload,expected=200,key) {
    const response=await demo.app.inject({method,url:root+path,payload,headers:{
      authorization:'Bearer '+token,...(key&&{'idempotency-key':key}),
      ...(Buffer.isBuffer(payload)&&{'content-type':'application/octet-stream'})
    }})
    assert.equal(response.statusCode,expected,method+' '+path+' '+(response.statusCode===expected?'':response.body))
    return response.headers['content-type']?.includes('application/json')?response.json():response.rawPayload
  }
  return {
    call,token,
    upload:(name,bytes)=>call('POST','/files?name='+encodeURIComponent(name),bytes),
    async run(path,body,key=randomUUID()) {
      const {operationId}=await call('POST',path,body,202,key)
      return waitFor(async()=>{
        const current=await call('GET','/operations/'+operationId)
        return current.status!=='running' && current
      },path)
    },
    async create(format,details={}) {
      return call('POST','/makings',{title:'创作 '+format,brief:'准备团队教程',format,entry:'ai',...details},200,randomUUID())
    }
  }
}

export async function waitFor(check,description,timeout=30000) {
  const until=Date.now()+timeout
  while (Date.now()<until) {
    const value=await check()
    if (value) return value
    await pause(80)
  }
  assert.fail('未等到 '+description)
}

export function taskInput(task) {
  const user=task.payload.prompts.user
  const separator=user.lastIndexOf('\n参数：')
  return {system:task.payload.prompts.system,evidence:JSON.parse(user.slice('资料：'.length,separator)),
    payload:JSON.parse(user.slice(separator+'\n参数：'.length).split('\n')[0])}
}

export async function fakeMakingNode(demo,user,{capabilities={},respond,calls=[]}={}) {
  const {token}=makingApi(demo,user)
  const node=await startWorkNode({userId:user,teamId:demo.teamId??'demo',sessionId:'fixture',workspaceId:'fixture',allowImage:true,active:()=>true,
    runtime:{
      identity:async()=>user,generation:()=>1,validSession:()=>true,
      capabilities:async()=>({text:true,image:true,vision:true,maxOutput:8000,...capabilities}),
      async run(task,_session,signal) {
        const input=task.kind==='image'?null:taskInput(task)
        calls.push({task,input})
        const value=await respond?.(task,input,signal)??defaultResponse(task,input)
        if (task.kind==='image') return {base64:(value??png).toString('base64'),model:'测试生图'}
        return {text:JSON.stringify(value),model:'测试文字'}
      }
    },
    async request(path,options) {
      const response=await demo.app.inject({method:'POST',url:path,payload:options.body,
        headers:{...options.headers,authorization:'Bearer '+token}})
      return new Response(response.body,{status:response.statusCode})
    }
  })
  await node.ready()
  return node
}

export function defaultResponse(task,input) {
  if (task.kind==='image') return png
  const {system,payload}=input
  if (system.includes('{format,alternatives[],known:')) return {format:'copy',alternatives:[],known:{},missing:[]}
  if (system.includes('{items:[{id,role,reason}]}')) return {items:[]}
  if (system.includes('{title,coverText,outline[]')) return copyPlan({rulesApplied:(payload.experience??[]).map(rule=>({
    rule:rule.id,how:'先给结论'})),...(payload.format==='post'&&{images:[{anchor:'开场后',caption:'图解'}]})})
  if (system.includes('{text:"纯文本正文"}')) return {text:'替身模型写出的正文'}
  if (system.includes('{images:[{scene,prompt')) return {images:[imagePlan()]}
  if (system.includes('{slides:[{title,bullets')) return {slides:[slide()]}
  if (system.includes('{shots:[{visual,voiceover')) return {shots:[shot()],totalSeconds:5}
  if (system.includes('{goal,examples[],steps')) return {goal:'核对输入',examples:[{input:'甲',output:'甲表'},{input:'乙',output:'乙表'}],
    steps:[{action:'整理',tool:'',input:'文字',output:'核对表',human:'确认'}],acceptance:['逐条核对'],skillDraft:'# 核对'}
  return {summary:'测试摘要',tags:['教程'],outline:'测试提纲'}
}
