import assert from 'node:assert/strict'
import { fullCard } from './material-fixtures.mjs'
import { dismissInitialTodos, withTeamBrowser } from './team-browser-fixture.mjs'

let expired = false
let memberBHasAccess = true
await withTeamBrowser(async ({instance, signIn, nav}) => {
  await instance.pool.query("INSERT INTO teams(id,name) VALUES('second','第二组织')")
  const memberA = await signIn('测试成员甲'), memberB = await signIn('测试成员乙'), admin = await signIn('管理员')
  async function chooseTeam(id) {
    const context = memberA.locator('.tm-context')
    await context.locator('summary').click()
    const select=context.getByRole('combobox', { name: /^(当前团队|Current team)$/ })
    if (await select.inputValue()!==id) await dismissInitialTodos(memberA,()=>select.selectOption(id))
    if (await context.getAttribute('open') !== null) await context.locator('summary').click()
  }
  await chooseTeam('demo')
  const seed = async (method, path, payload) => {
    const token = instance.tokens.find(member => member.id === '测试成员甲').token
    const response = await instance.app.inject({method, url:'/v1/teams/demo' + path,
      headers:{authorization:'Bearer ' + token}, payload})
    assert.equal(response.statusCode,200)
    return response.json()
  }
  const material = await seed('POST','/materials',fullCard('prompt',{title:'原始标题',body:'用于验证撤销'}))
  await seed('PATCH','/materials/'+material.id,{version:material.version,title:'编辑后的标题'})
  const idea = await seed('POST','/ideas',{title:'撤销卡位测试'})
  const boardPosition = async () => (await seed('GET','/boards/'+encodeURIComponent('测试成员甲'))).items.find(row=>row.id===idea.id).pos
  const originalPosition = await boardPosition()
  await seed('PUT','/ideas/'+idea.id+'/position',{version:originalPosition.version,x:502,y:163})
  const undoResponse = () => memberA.waitForResponse(r=>r.url().endsWith('/undo') && r.request().method()==='POST')
  await Promise.all([undoResponse(),memberA.getByRole('button',{name:'撤销上一步',exact:true}).click()])
  assert.equal((await boardPosition()).x,originalPosition.x)
  assert.equal((await boardPosition()).y,originalPosition.y)
  const capture = memberA.getByRole('button',{name:'新建灵感',exact:true})
  await capture.click()
  const entry = memberA.getByRole('dialog').getByLabel('标题',{exact:true})
  await entry.focus()
  await memberA.keyboard.insertText('native undo')
  await memberA.keyboard.press('Control+z')
  assert.equal(await entry.inputValue(),'')
  assert.equal((await seed('GET','/materials/'+material.id)).title,'编辑后的标题')
  await memberA.getByRole('dialog').getByRole('button',{name:'关闭',exact:true}).click()
  await memberA.locator('nav button').first().focus()
  await Promise.all([undoResponse(),memberA.keyboard.press('Control+z')])
  assert.equal((await seed('GET','/materials/'+material.id)).title,'原始标题')
  await memberA.keyboard.press('Control+z')
  await memberA.getByRole('alert').filter({hasText:'没有可撤销的操作'}).waitFor()
  const preferences = (page, select, value) => Promise.all([
    page.waitForResponse(r=>r.url().endsWith('/preferences') && r.request().method()==='PUT' && r.ok()),
    select.selectOption(value)
  ])
  await nav(memberA,'设置')
  await preferences(memberA,memberA.getByLabel('外观'),'dark')
  await memberA.waitForFunction(()=>document.querySelector('.tm-desk')?.style.colorScheme==='dark')
  await seed('PUT','/preferences',{data:{language:'en'}})
  assert.equal((await seed('GET','/preferences')).data.language,'en')
  assert.equal(await memberA.getByLabel('工作台语言').count(),0)
  await nav(memberB,'设置')
  assert.equal(await memberB.getByLabel('外观').inputValue(),'auto')
  assert.equal(await memberB.getByRole('heading',{name:'工作台角色'}).count(),0)
  await chooseTeam('second')
  await nav(memberA,'设置')
  assert.equal(await memberA.getByLabel('外观').inputValue(),'auto')
  await chooseTeam('demo')
  await memberA.locator('nav').getByRole('button',{name:'设置',exact:true}).waitFor()
  await memberA.reload()
  await chooseTeam('demo')
  await nav(memberA,'设置')
  await memberA.getByLabel('外观').locator('option[value=dark]:checked').waitFor({state:'attached'})
  assert.equal(await memberA.getByLabel('外观').inputValue(),'dark')
  assert.equal(await memberA.getByLabel('工作台语言').count(),0)
  await nav(admin,'设置')
  const row=admin.locator('.tm-settings article').filter({hasText:'测试成员乙'})
  assert.equal(await admin.getByLabel('Work 用户 ID').count(),0)
  memberBHasAccess = false
  await memberB.reload()
  await memberB.getByText('请联系 Work 组织管理员，确认你已加入组织并获准使用社媒工作台。').waitFor()
  memberBHasAccess = true
  await memberB.reload()
  await nav(memberB,'设置')
  await Promise.all([
    admin.waitForResponse(r => r.url().includes('/members/') && r.request().method() === 'PUT' && r.ok()),
    row.getByLabel('工作台角色').selectOption('admin')
  ])
  await memberB.reload()
  await nav(memberB,'设置')
  await memberB.getByRole('heading',{name:'工作台角色'}).waitFor()
  expired = true
  await memberB.reload()
  await memberB.getByLabel('访问票据').waitFor()
  expired = false
  await memberB.getByLabel('访问票据').fill(instance.tokens.find(x=>x.id==='测试成员乙').token)
  await memberB.getByRole('button',{name:'连接',exact:true}).click()
  await memberB.locator('nav').waitFor()
  await memberB.locator('.tm-context > summary').click()
  await memberB.getByRole('button',{name:'断开连接'}).click()
  await memberB.getByLabel('访问票据').waitFor()
  console.log('PASS Edge: two organizations, private preferences, board and record undo, native text undo, revoke/restore/promote, expired credential, reconnect and sign out')
}, {verify: base => async token => {
  const me = await base(token)
  if (expired && me.id === '测试成员乙') throw Object.assign(Error('Work 身份已过期'),{statusCode:401})
  return {...me, teamIds:me.id==='测试成员甲'?['demo','second']:me.id==='测试成员乙'&&!memberBHasAccess?[]:['demo']}
}})
