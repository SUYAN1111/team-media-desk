import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import { openBlankCopy, withTeamBrowser } from './team-browser-fixture.mjs'
import { fullCard } from './material-fixtures.mjs'

const output = resolve(process.env.TEAM_SCREENSHOT_DIR || '.qa/baseline')
const button = (scope, name) => scope.getByRole('button', { name, exact: true })
await mkdir(output, { recursive: true })

await withTeamBrowser(async ({ instance, signIn, nav }) => {
  async function create(collection, payload) {
    const response = await instance.app.inject({
      method: 'POST', url: '/v1/teams/demo/' + collection, payload,
      headers: { authorization: 'Bearer ' + instance.tokens.find(member => member.id === '管理员').token }
    })
    assert.equal(response.statusCode, 200, response.body)
  }

  await create('materials', fullCard('experience', { title: '基线素材 · 封面先写结论', body: '标题先给结论，正文解释依据。' }))
  await create('artifacts', { title: '基线成品 · 团队分享', body: '记录一条已经验证的团队经验。' })
  const page = await signIn('管理员')
  await page.setViewportSize({ width: 1440, height: 1000 })

  async function shot(name, ready) {
    await ready.waitFor()
    await page.screenshot({ path: resolve(output, name + '.png'), animations: 'disabled', fullPage: true })
    console.log('基线截图 · ' + name)
  }

  await nav(page, '灵感')
  await shot('01-灵感', page.locator('.ti-home'))
  await page.route('**/hotspots/boards/today?*', route => route.fulfill({
    json: { items: [{id: 'baseline-hot', provider: '测试', source: '测试',
      title: '基线热点 · 中文 PPT 排版', summary: '封面先写结论。'}], total: 1 }
  }))
  await nav(page, '热点')
  await shot('02-热点', page.getByText('基线热点 · 中文 PPT 排版', { exact: true }).first())
  await nav(page, '素材')
  const material = page.getByText('基线素材 · 封面先写结论', { exact: true }).first()
  await shot('03-素材列表', material)
  await material.click()
  await shot('04-素材编辑器', page.getByRole('dialog', { name: '素材详情' }))
  await button(page.getByRole('dialog'), '关闭').click()
  await nav(page, '风格')
  await shot('05-风格', page.locator('.tm-library'))
  await nav(page, '成品')
  await page.getByText('基线成品 · 团队分享', { exact: true }).first().click()
  await shot('06-成品详情', page.getByRole('dialog', { name: '成品详情' }))
  await button(page.getByRole('dialog'), '关闭').click()
  await nav(page, '一键创作')
  await button(page, 'AI 帮我做').click()
  await shot('07-一键制作工作室', page.getByRole('dialog', { name: '一键创作' }))
  await button(page.getByRole('dialog'), '关闭').click()
  await openBlankCopy(page,'基线文案')
  await shot('08-工作稿编辑器', page.getByRole('dialog', { name: '工作稿详情' }))
  await button(page.getByRole('dialog'), '关闭').click()
  await nav(page, '日历')
  await shot('09-日历', page.getByRole('region', { name: '日历' }))
  await nav(page, '数据台')
  await shot('10-数据台', page.getByText('定制我的数据台', { exact: true }))
  await nav(page, '设置')
  await shot('11-设置', page.getByRole('heading', { name: '工作台角色', exact: true }))
}, { pollHotspots: false })
