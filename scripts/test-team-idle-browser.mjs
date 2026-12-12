import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { withTeamBrowser } from './team-browser-fixture.mjs'
import { upsertMissingDemand } from '../service/demands.ts'
import { fakeMakingNode } from './team-making-fixture.mjs'

const minute=60000
const button=(page,name)=>page.getByRole('button',{name,exact:true})
const setVisibility=(page,value)=>page.evaluate(value=>{
  window.qaVisibility=value
  document.dispatchEvent(new Event('visibilitychange'))
},value)

await withTeamBrowser(async({instance,signIn,nav})=>{
  const server=instance.app.server, calls=[]
  const listener=req=>calls.push(req.url?.split('?')[0]??'')
  server.prependListener('request',listener)
  try {
    await upsertMissingDemand(instance.pool,'demo','初次打开能看到的待办')
    const page=await signIn('管理员')
    const initial=page.getByRole('dialog',{name:'你有新的待办'})
    await initial.waitFor()
    const readSeen=page.waitForResponse(response=>response.ok()&&response.url().endsWith('/todos/seen'))
    await button(initial,'稍后查看').click()
    await readSeen
    await nav(page,'素材')
    await page.getByRole('heading',{name:'素材',exact:true}).waitFor()
    const badge=page.locator('.tm-todo-count')
    await badge.waitFor()
    const before=Number(await badge.textContent())

    await setVisibility(page,'hidden')
    await delay(200)
    const hidden=calls.length
    await upsertMissingDemand(instance.pool,'demo','后台新增待办')
    await page.clock.runFor(30*minute)
    await delay(250)
    assert.equal(calls.length,hidden,'页面隐藏 30 分钟无团队服务请求')
    assert.equal(Number(await badge.textContent()),before)
    const resumed=page.waitForResponse(response=>response.ok()&&response.url().endsWith('/todos'))
    await setVisibility(page,'visible')
    await resumed
    await badge.filter({hasText:new RegExp('^'+(before+1)+'$')}).waitFor()
    assert.equal(await initial.count(),0,'已打开页面更新角标，不重复弹出首次待办')

    await page.clock.runFor(5*minute+10000)
    await delay(250)
    const idle=calls.length
    await page.clock.runFor(10*minute)
    await delay(250)
    assert.equal(calls.length,idle,'可见但空闲后 10 分钟无定时请求')
    const input=page.waitForResponse(response=>response.ok()&&response.url().endsWith('/todos'))
    await page.evaluate(()=>window.dispatchEvent(new KeyboardEvent('keydown',{key:'Shift'})))
    await input
    assert.ok(calls.length>idle)
    const began=Promise.withResolvers(), complete=Promise.withResolvers()
    const node=await fakeMakingNode(instance,'管理员',{respond:async _task=>{
      began.resolve()
      await complete.promise
      return {format:'copy',alternatives:[],known:{},missing:[]}
    }})
    try {
      await nav(page,'一键创作')
      await button(page.locator('.tm-library'),'AI 帮我做').click()
      const form=page.getByRole('dialog',{name:'一键创作',exact:true})
      await form.getByLabel('成品名称').fill('隐藏期间的需求分析')
      await form.getByLabel('创作需求').fill('写一篇介绍')
      await button(form,'分析创作需求').click()
      await began.promise
      await setVisibility(page,'hidden')
      const whileHidden=page.waitForResponse(response=>/\/operations\//.test(response.url()) && response.ok())
      await page.clock.runFor(3000)
      await whileHidden
      complete.resolve()
      for (let i=0;i<6 && !await form.getByRole('group',{name:'需求卡'}).count();i++) {
        await delay(200)
        await page.clock.runFor(2200)
      }
      await form.getByRole('group',{name:'需求卡'}).waitFor()
      assert.equal(await form.getByLabel('创作类型').inputValue(),'copy')
    } finally {complete.resolve();node.stop()}
    console.log('L12 Edge：隐藏 30 分钟及可见空闲后无定时请求；恢复后更新待办，首开弹窗保留；后台长操作继续并完成。')
  } finally {server.removeListener('request',listener)}
},{
  keepInitialTodos:true,
  async pageSetup(page) {
    await page.clock.install({time:new Date()})
    await page.addInitScript(()=>{
      window.qaVisibility='visible'
      Object.defineProperty(document,'visibilityState',{get:()=>window.qaVisibility})
    })
  }
})
