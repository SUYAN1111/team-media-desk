import assert from 'node:assert/strict'
import { withTeamBrowser } from './team-browser-fixture.mjs'
import { archiveWecom } from '../service/jobs-wecom.ts'

const button = (root, name) => root.getByRole('button', {name, exact: true})
const dialog = page => page.getByRole('dialog')
const title = '城市夜间巴士采访'
const original = '访谈末班车司机。'
const adaptation = '补充周五夜班实测，采访两位乘客。'
const tile = page => page.locator('.tm-tile').filter({has: page.getByText(title, {exact: true})})

await withTeamBrowser(async ({signIn,instance}) => {
  const memberB = await signIn('测试成员乙')
  await button(memberB, '新建灵感').click()
  await dialog(memberB).getByLabel('标题', {exact: true}).fill(title)
  await dialog(memberB).getByLabel('完整原话').fill(original)
  await button(dialog(memberB), '保存灵感').click()
  await dialog(memberB).waitFor({state: 'hidden'})

  const memberA = await signIn('测试成员甲')
  const scope = memberA.getByLabel('灵感板')
  await scope.selectOption('')
  await tile(memberA).click()
  await button(dialog(memberA), '加入我的灵感').click()
  await dialog(memberA).getByText('测试成员甲 · 引自测试成员乙', {exact: true}).click()
  await dialog(memberA).getByRole('button', {name: '测试成员乙 · '+title+' · v1'}).waitFor()
  await dialog(memberA).getByLabel('标签', {exact: true}).fill('我的采访计划')
  await button(dialog(memberA), '保存灵感').click()
  await dialog(memberA).waitFor({state: 'hidden'})
  await tile(memberA).first().waitFor()
  assert.equal(await tile(memberA).count(), 1)
  assert.match(await tile(memberA).innerText(), /测试成员乙/)

  await scope.selectOption('测试成员甲')
  await tile(memberA).getByText('我的采访计划', {exact: true}).waitFor()
  await tile(memberA).click()
  await dialog(memberA).getByLabel('完整原话').fill(adaptation)
  await button(dialog(memberA), '保存灵感').click()
  await dialog(memberA).waitFor({state: 'hidden'})
  await scope.selectOption('')
  const changed = tile(memberA).filter({hasText: '测试成员甲 · 引自测试成员乙'})
  await changed.waitFor()
  assert.equal(await tile(memberA).count(), 2)
  assert.match(await changed.innerText(), /改编公开/)
  await changed.click()
  await dialog(memberA).getByLabel('完整原话').fill(original)
  await button(dialog(memberA), '保存灵感').click()
  await dialog(memberA).waitFor({state: 'hidden'})
  await changed.waitFor({state: 'detached'})
  assert.equal(await tile(memberA).count(), 1)
  await scope.selectOption('测试成员甲')
  await tile(memberA).getByText('我的采访计划', {exact: true}).waitFor()
  await tile(memberA).click()
  assert.equal(await dialog(memberA).getByLabel('完整原话').inputValue(), original)
  await dialog(memberA).getByLabel('添加文件').setInputFiles({
    name: '乘客访谈.txt', mimeType: 'text/plain', buffer: Buffer.from('周五末班车访谈记录')
  })
  await dialog(memberA).getByRole('link', {name: '乘客访谈.txt'}).waitFor()
  await button(dialog(memberA), '保存灵感').click()
  await dialog(memberA).waitFor({state: 'hidden'})
  await scope.selectOption('')
  await changed.click()
  await button(dialog(memberA), '移除').click()
  await button(dialog(memberA), '保存灵感').click()
  await dialog(memberA).waitFor({state: 'hidden'})
  await changed.waitFor({state: 'detached'})
  assert.equal(await tile(memberA).count(), 1)
  console.log('通过：个人收藏与整理、改写后署名、撤回改写、增删附件和复制来源。')

  const gif=Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==','base64')
  const binding={teamId:'demo',ownerId:'测试成员乙',enterpriseId:'corp',botId:'bot',senderId:'wx-memberB'}
  const saved=await archiveWecom(instance.pool,binding,{body:{chattype:'single',aibotid:'bot',
    from:{userid:'wx-memberB'},msgid:'old-image',mixed:{msg_item:[{msgtype:'text',text:{content:'企微旧图'}},
      {msgtype:'image',image:{url:'one'}},{msgtype:'image',image:{url:'two'}}]}}},async()=>({buffer:gif}))
  const current=(await instance.pool.query('SELECT data FROM desk_records WHERE id=$1',[saved])).rows[0]
  const ids=current.data.attachments.map(file=>file.id)
  await instance.pool.query("UPDATE desk_records SET data=jsonb_set(data,'{attachments}',$2::jsonb) WHERE id=$1",[saved,JSON.stringify(ids)])
  const photo=page=>page.locator('[data-card="'+saved+'"] img.md-media')
  async function decoded(locator,id) {
    await locator.waitFor({state:'attached'})
    await locator.evaluate(async img=>{img.loading='eager';await img.decode()})
    assert.equal(await locator.evaluate(img=>img.naturalWidth),1)
    assert.ok((await locator.getAttribute('src')).endsWith('/files/'+id))
  }
  await memberB.reload()
  await decoded(photo(memberB),ids[0])
  await scope.selectOption('测试成员乙')
  await scope.selectOption('')
  await decoded(photo(memberA),ids[0])
  await memberA.locator('[data-card="'+saved+'"]').click()
  const originals=dialog(memberA).locator('.tm-attachment img')
  await decoded(originals.nth(0),ids[0])
  await decoded(originals.nth(1),ids[1])
  console.log('通过：旧企微多图在个人画布和团队墙显示第一张原图，详情按原序显示两张图片。')
})
