import assert from 'node:assert/strict'
import { withTeamBrowser } from './team-browser-fixture.mjs'
import { formWorkerSite } from '../service/wecom-worker-sites.ts'
import { openLegacy } from './team-legacy-browser.mjs'

const records = []
const formUrl = 'https://doc.weixin.qq.com/forms/idea-fixture'
const wecomForms = { source:() => ({
  list:async () => ({records:[...records]}),
  download:async () => { throw Object.assign(Error('企微图片暂不可下载'), {statusCode:422}) }
}) }
const button = (root, name) => root.getByRole('button', {name, exact:true})
async function openForm(page) {
  await openLegacy(page,'wecom')
  return page.getByRole('dialog', {name:'企业微信记灵感'})
}

await withTeamBrowser(async ({signIn,nav,instance}) => {
  const admin = await signIn('管理员')
  assert.equal(await button(admin,'企业微信记灵感').count(),0)
  const settings = await openForm(admin)
  await settings.getByLabel('成员填写链接').fill(formUrl)
  await settings.getByLabel('企业 ID').fill('fixture-corp')
  await settings.getByLabel('应用 Secret').fill('test-secret')
  await settings.getByLabel('智能表格文档 ID').fill('fixture-document')
  await settings.getByLabel('数据表 ID').fill('fixture-sheet')
  await button(settings, '测试连接').click()
  await settings.getByText('连接测试通过。').waitFor()
  await button(settings, '保存收集表设置').click()
  await settings.getByText('管理成员绑定').click()
  await settings.getByLabel('工作台成员').selectOption('测试成员甲')
  await settings.getByLabel('企业微信 UserID').fill('wecom-memberA')
  await button(settings, '保存成员绑定').click()
  await settings.getByText('成员绑定已更新。').waitFor()
  await button(settings, '关闭').click()

  const member = await signIn('测试成员乙')
  assert.equal(await button(member,'企业微信记灵感').count(),0)
  // Inspect another board to ensure that the caller remains the signed-in member.
  const scope = member.getByLabel('灵感板')
  await scope.selectOption('测试成员甲')
  const personal = await openForm(member)
  assert.equal(await personal.getByRole('link', {name:'打开记灵感表单'}).getAttribute('href'), formUrl)
  assert.equal(await personal.getByText('管理成员绑定').count(), 0)
  assert.equal(await personal.getByLabel('应用 Secret').count(), 0)
  await personal.getByLabel('企业微信账号（通讯录 UserID，可选）').fill('wecom-memberB')
  await button(personal, '获取绑定码').click()
  const code = await personal.locator('code').innerText()
  assert.match(code, /^绑定工作台 /)
  records.push({id:'binding-fixture', userid:'wecom-memberB', title:code, body:code, attachments:[]})
  await button(personal, '立即同步').click()
  await personal.getByText('wecom-memberB',{exact:true}).waitFor()
  assert.equal(await personal.getByText('已绑定 · wecom-memberB').count(), 0)
  await button(personal, '确认绑定这个账号').click()
  await personal.getByText('已绑定 · wecom-memberB').waitFor()
  records.push({id:'idea-fixture', userid:'wecom-memberB', title:'来自手机的灵感', body:'采访夜班司机', attachments:[]},
    {id:'photo-fixture', userid:'wecom-memberB', title:'公园采风照片', body:'', attachments:[{name:'竹林.jpg'},{name:'花径.jpg'}]},
    {id:'other-fixture', userid:'wecom-memberA', title:'其他成员的提交', body:'另一份记录', attachments:[]})
  await button(personal, '立即同步').click()
  await personal.getByText(/已入库 1/).waitFor()
  const pending = personal.getByRole('listitem').filter({hasText:'公园采风照片'})
  await pending.getByText('附件待同步').waitFor()
  assert.match(await pending.innerText(), /附件 × 2/)
  assert.equal(await personal.getByText('其他成员的提交').count(), 0)
  await personal.getByRole('listitem').filter({hasText:'来自手机的灵感'}).getByText('已存入灵感').waitFor()
  await button(personal, '立即同步').click()
  await personal.getByText(/已入库 0/).waitFor()
  await button(personal, '关闭').click()
  await member.goto(instance.origin)
  await scope.selectOption('测试成员乙')
  await member.locator('.tm-card').filter({hasText:'来自手机的灵感'}).waitFor()
  assert.equal(await member.locator('.tm-card').filter({hasText:'来自手机的灵感'}).count(), 1)
  await scope.selectOption('测试成员甲')
  assert.equal(await member.locator('.tm-card').filter({hasText:'其他成员的提交'}).count(), 0)
  records.push({id:'login-fixture', userid:'wecom-memberB', title:'进入灵感页时同步', body:'第二天的灵感', attachments:[]})
  const returning = await signIn('测试成员乙')
  assert.equal(await returning.locator('.tm-card').filter({hasText:'进入灵感页时同步'}).count(),0)
  const sync=returning.waitForResponse(res=>res.url().endsWith('/wecom-form/sync')&&res.ok())
  await openLegacy(returning,'idea-sync')
  await sync
  await returning.goto(instance.origin)
  await returning.locator('.tm-card').filter({hasText:'进入灵感页时同步'}).waitFor()
  const linked = await openForm(returning)
  await button(linked,'解除绑定').click()
  await button(linked,'确认解除绑定').click()
  await button(linked,'获取绑定码').waitFor()
  await admin.goto(instance.origin)
  await nav(admin,'设置')
  await admin.getByText('企微记灵感 · 同步服务器',{exact:true}).click()
  await admin.getByText('使用本机同步',{exact:true}).waitFor()
  const serverAddress = 'https://sync-fixture.example.org'
  await formWorkerSite(instance.pool,serverAddress).heartbeat()
  await admin.getByLabel('同步服务器地址').fill(serverAddress)
  await button(admin,'连接同步服务器').click()
  await admin.getByText('服务器在线，可在电脑关机时同步',{exact:true}).waitFor()
  await button(admin,'切回本机同步').click()
  await admin.getByText('使用本机同步',{exact:true}).waitFor()
  console.log('通过：管理员连接收集表、切换同步服务器，成员绑定与解绑、登录同步、手动同步、附件状态与去重。')
}, {wecomForms})
