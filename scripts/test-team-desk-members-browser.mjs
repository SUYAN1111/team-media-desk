import assert from 'node:assert/strict'
import { withTeamBrowser } from './team-browser-fixture.mjs'

// L13 Edge: a newcomer waits for approval; the admin approves, removes and the person must ask again.
const button = (scope, name) => scope.getByRole('button', {name, exact:true})

await withTeamBrowser(async ({instance, browser, signIn, nav}) => {
  await instance.pool.query("UPDATE team_members SET active=false WHERE team_id='demo' AND user_id='测试成员乙'")
  const token = instance.tokens.find(member => member.id === '测试成员乙').token
  const newcomer = await (await browser.newContext({locale:'zh-CN'})).newPage()
  await newcomer.goto(instance.origin)
  await newcomer.getByLabel('访问票据').fill(token)
  await button(newcomer, '连接').click()
  await newcomer.getByText('已提交加入申请', {exact:false}).waitFor()
  assert.equal(await newcomer.locator('nav').count(), 0, '未批准前不能进入工作台')

  const admin = await signIn('管理员')
  await nav(admin, '设置')
  await admin.getByRole('heading', {name:'团队成员', exact:true}).waitFor()
  const waiting = admin.locator('.tm-list article').filter({hasText:'测试成员乙'}).first()
  await button(waiting, '通过').click()
  await admin.getByText('当前没有待批准的申请。').waitFor()

  await button(newcomer, '刷新').click()
  await newcomer.locator('nav').waitFor()

  const row = admin.locator('.tm-list article').filter({hasText:'测试成员乙'}).filter({has:admin.locator('select')})
  await button(row, '移出团队').click()
  await button(row, '确认移出').click()
  await admin.getByText('已移出或未通过').waitFor()

  await newcomer.reload()
  await newcomer.getByText('已提交加入申请', {exact:false}).waitFor()
  assert.equal(await newcomer.locator('nav').count(), 0, '移出后立即失去访问')
  console.log('L13 Edge：新同事待批准、管理员通过后进入、移出后立即失去访问并需重新申请。')
}, {
  verify: verify => async token => ({...await verify(token), teamIds:[], authMethod:'work-visitor', membership:'desk'})
})
