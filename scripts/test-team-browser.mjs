import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { startDemo } from '../service/demo.ts'
import { makingApi } from './team-making-fixture.mjs'
import { dismissInitialTodos } from './team-browser-fixture.mjs'
import { openLegacy } from './team-legacy-browser.mjs'

const directory = await mkdtemp(join(tmpdir(),'team-desk-browser-'))
let instance, browser
try {
  instance = await startDemo(directory,0)
  const {pool} = instance
  const version = {id:'asset',teamId:'demo',kind:'artifact',authorId:'测试成员乙',title:'第一版标题',body:'第一版正文',subtype:'text',version:1,tags:[],data:{}}
  await pool.query("INSERT INTO desk_records(team_id,id,kind,author_id,title,body,subtype,version) VALUES ('demo','asset','artifact','测试成员乙','第二版标题','第二版正文','text',2)")
  await pool.query("INSERT INTO desk_versions(team_id,id,version,snapshot) VALUES('demo','asset',1,$1),('demo','asset',2,$2)",[JSON.stringify(version),JSON.stringify({...version,version:2,title:'第二版标题',body:'第二版正文'})])
  await pool.query("INSERT INTO desk_connections(id,team_id,owner_id,platform,label,target_id,secret) VALUES('channel','demo','测试成员乙','telegram','测试频道','-1001','fixture')")
  for (const [id,state] of [['1','sent'],['2','sent'],['3','unknown']]) {
    await pool.query(`INSERT INTO desk_deliveries(id,team_id,owner_id,artifact_id,artifact_version,connection_id,body,request_id,scheduled_at,status,actual_at,confirmed_at,receipt)
      VALUES($1,'demo','测试成员乙','asset',1,'channel',$2,$1,'2026-05-03',$3,CASE WHEN $3='sent' THEN '2026-05-03T16:30:00Z'::timestamptz END,now(),$4)`,
      [id,'投递文案'+id,state,JSON.stringify({ids:[id],confirmed:state==='sent'})])
  }
  await pool.query(`INSERT INTO desk_deliveries(id,team_id,owner_id,artifact_id,artifact_version,connection_id,body,request_id,scheduled_at)
    VALUES('missed','demo','测试成员乙','asset',2,'channel','错过排期需重排','missed',now()-interval '1 day')`)
  browser=await chromium.launch(process.env.BROWSER_PATH ? {executablePath:process.env.BROWSER_PATH,headless:true} : {channel:process.env.BROWSER_CHANNEL || 'msedge',headless:true})
  const errors=[]
  async function signIn(person) {
    const ctx=await browser.newContext({locale:'zh-CN'})
    const page=await ctx.newPage()
    page.on('pageerror',e=>errors.push(e.message))
    await page.goto(instance.origin)
    await page.getByLabel('访问票据').fill(instance.tokens.find(t=>t.id===person).token)
    await dismissInitialTodos(page,() => page.getByRole('button',{name:'连接',exact:true}).click())
    await page.locator('nav').waitFor()
    return page
  }
  const nav=(p,name)=>p.locator('nav').getByRole('button',{name,exact:true}).click()
  const memberB=await signIn('测试成员乙')
  await nav(memberB,'帖子')
  await memberB.getByText('旧 API · 只读',{exact:true}).first().waitFor()
  assert.equal(await memberB.getByText('旧 API · 只读',{exact:true}).count(),2)
  assert.equal(await memberB.getByRole('button',{name:'更新数据',exact:true}).count(),0)
  assert.equal(await memberB.getByRole('dialog',{name:'你的发布有待处理事项'}).count(),0)
  const {call}=makingApi(instance,'测试成员乙')
  const pending=(await call('GET','/deliveries?attention=1')).items
  assert.deepEqual(pending.map(row=>row.status).sort(),['failed','unknown'])
  const unknown=pending.find(row=>row.id==='3')
  const confirmed=await call('POST','/deliveries/3/confirm-not-sent',{version:unknown.version,confirmed:true})
  const restored=await call('POST','/deliveries/3/return-to-drafts',{version:confirmed.version})
  assert.equal((await call('GET','/drafts/'+restored.draft.id)).body,'投递文案3')
  const missed=pending.find(row=>row.id==='missed')
  await call('PATCH','/deliveries/missed',{
    version:missed.version,retry:true,scheduledAt:(new Date().getFullYear()+1)+'-01-02T08:00:00+08:00'
  })
  assert.deepEqual((await call('GET','/deliveries?attention=1')).items,[])
  assert.equal((await pool.query("SELECT status FROM desk_deliveries WHERE id='missed'")).rows[0].status,'scheduled')
  assert.equal(await memberB.locator('nav').getByText('账号与 API',{exact:true}).count(),0)
  await openLegacy(memberB,'accounts')
  await memberB.getByRole('heading',{name:'我的 Telegram 发布连接'}).waitFor()
  assert.equal(await memberB.getByRole('heading',{name:'团队数据采集'}).count(),0)
  await memberB.goto(instance.origin)
  await nav(memberB,'数据台')
  await memberB.getByText('定制我的数据台',{exact:true}).waitFor()
  const saved=memberB.waitForResponse(r=>r.url().endsWith('/preferences')&&r.request().method()==='PUT'&&r.ok())
  await memberB.getByLabel('观察周期').selectOption('month')
  await saved
  await nav(memberB,'日历')
  await memberB.getByLabel('月份').fill('2026-05')
  const cell=memberB.getByRole('button',{name:/2026-05-04 测试成员乙/})
  await cell.click()
  assert.equal(await cell.locator('.tm-cal-avatar').count(),1)
  await memberB.getByText('投递文案1',{exact:true}).waitFor()
  await memberB.getByText('投递文案2',{exact:true}).waitFor()
  assert.equal(await memberB.getByText('投递文案3',{exact:true}).count(),0)
  await memberB.getByRole('button',{name:/查看成品 v1/}).first().click()
  await memberB.getByText('第一版正文',{exact:true}).or(memberB.locator('textarea').filter({hasText:'第一版正文'})).first().waitFor()
  await memberB.getByRole('dialog').getByRole('button',{name:'关闭',exact:true}).click()
  await nav(memberB,'数据台')
  await memberB.getByText('定制我的数据台',{exact:true}).waitFor()
  assert.equal(await memberB.getByLabel('观察周期').inputValue(),'month')
  const admin=await signIn('管理员')
  assert.equal(await admin.getByRole('dialog',{name:'你的发布有待处理事项'}).count(),0)
  assert.equal(await admin.locator('nav').getByText('账号与 API',{exact:true}).count(),0)
  await openLegacy(admin,'accounts')
  await admin.getByRole('heading',{name:'团队数据采集'}).waitFor()
  await admin.goto(instance.origin)
  await nav(admin,'数据台')
  await admin.getByText('定制我的数据台',{exact:true}).waitFor()
  assert.equal(await admin.getByLabel('观察周期').inputValue(),'today')
  assert.deepEqual(errors,[])
  console.log('通过：两个独立浏览器身份、账号权限、个人仪表盘持久化、跨日头像去重、逐帖文案与成品历史版本。')
} finally {
  try { await browser?.close(); await instance?.stop() }
  finally { await rm(directory,{recursive:true,force:true}) }
}
