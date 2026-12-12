import assert from 'node:assert/strict'
import { seedHotItems, withTeamBrowser } from './team-browser-fixture.mjs'
import { archiveHotBoard } from '../service/hotspot-search.ts'
import { readHotspots } from '../service/jobs-feed.ts'

const asOf = '2026-11-25T10:00:00Z'
const date = '2026-11-25'
const makeRows = (key, count) => Array.from({length: count}, (_, i) => ({
  boardKey: key, id: key + '-' + i, url: 'https://example.org/news/' + key + '/' + i,
  title: key + ' 项目 ' + (i + 1), source: key, rank: i + 1, observedAt: asOf
}))

await withTeamBrowser(async ({instance, signIn, nav}) => {
  const featured = makeRows('github-day', 10).map(row => ({ ...row, title: '选题 ' + row.rank }))
  await instance.pool.query("UPDATE desk_hot_edition SET items=$1::jsonb,as_of=now() WHERE singleton", [JSON.stringify(featured)])
  await seedHotItems(instance.pool, makeRows('dsh-popular', 16), 'dsh-popular')
  const page = await signIn('测试成员甲')
  const click = (name, scope = page) => scope.getByRole('button', {name, exact: true}).click()
  let modelCalls = 0
  await page.route('**/hotspots/chinese', async route => {
    modelCalls++
    await route.fulfill({json: {digest: 'browser-test', result: '测试摘要'}})
  })
  await page.route('**/source-preview', route => route.fulfill({json: {
    description: '来源简介', publishedAt: '2026-11-20T07:25:00Z',
    url: route.request().postDataJSON().url
  }}))
  await page.route('**/hotspots/stories/*', route => route.fulfill({json: {items: [{
    id: 'report-1', source: '测试原文', title: '报道一', url: 'https://example.org/report', reportedAt: asOf
  }]}}))
  await page.route('**/hotspots/boards/*', async route => {
    const url = new URL(route.request().url()), key = url.pathname.split('/').pop()
    let items, total
    const state = {asOf, checkedAt: asOf}
    if (key === 'today') {
      const isMore = url.searchParams.has('view')
      items = makeRows('github-day', isMore ? 2 : 10)
      items = items.map(row => ({...row, title: (isMore ? '候选 ' : '选题 ') + row.rank, reason: '本期进入趋势榜'}))
      total = isMore ? 2 : 12
    } else {
      const all = makeRows(key, 16)
      if (key === 'github-day') Object.assign(all[0], {totalStars: 321, metric: 45, metricLabel: '今日新增 Star', previousRank: 4})
      if (key === 'hn') Object.assign(all[0], {publishedAt: '2026-11-24T05:00:00Z', score: 432, comments: 86})
      if (key === 'aihot') Object.assign(all[0], {latestAt: asOf, storyId: 'story-1'})
      if (key === 'dsh-popular') {
        Object.assign(all[0], {metric:552, metricLabel:'来源合计下载', metricNote:'npm 官方 500 · 镜像 52；两者统计窗口不同'})
        state.error = '来源暂时不可用'
      }
      if (key === 'dsh-discover') {
        for (const row of all) {
          delete row.rank
          Object.assign(row, {discoveredAt:asOf, reason:'匹配「写作」用途，来自目录检索', summary:'帮助整理文章草稿'})
        }
        state.notice = '部分来源暂未取得，先展示已取得的内容'
      }
      const offset = (Number(url.searchParams.get('page')) - 1) * 10
      items = all.slice(offset, offset + 10)
      total = all.length
    }
    await route.fulfill({json: {items, total, featuredCount: 10, ...state, editionDate: date}})
  })

  await nav(page, '热点')
  await page.getByText('选题 1', {exact: true}).waitFor()
  assert.equal(await page.locator('.hb-list article').count(), 10)
  assert.equal(await page.locator('.hb-rank').count(), 0)
  const capture = page.getByRole('dialog', {name:'灵感详情'})
  for (let repeat = 0; repeat < 2; repeat++) {
    await click('加入灵感并整理素材', page.locator('.hb-list article').first())
    await capture.getByRole('heading', {name:'AI 辅助整理为素材'}).waitFor()
    await click('返回灵感', capture)
    await capture.getByText('原文由服务端读取 · 6 字', {exact:true}).waitFor()
    await click('关闭', capture)
  }
  assert.equal((await instance.pool.query("SELECT 1 FROM desk_records WHERE kind='idea' AND title='选题 1'")).rowCount, 1)
  assert.equal((await instance.pool.query("SELECT 1 FROM desk_records WHERE kind='material'")).rowCount, 0)
  assert.equal(modelCalls, 0, '打开整理不会调用模型或发布素材')
  await click('查看今日其余候选')
  await page.getByText('候选 1', {exact: true}).waitFor()
  assert.equal(await page.locator('.hb-list article').count(), 2)
  await click('返回今日选题')

  await click('GitHub 趋势')
  await page.getByRole('img', {name: '第 1 名', exact: true}).waitFor()
  await page.getByText('较上期升 3 名', {exact: true}).waitFor()
  await page.getByText('今日新增 Star 45 · 累计 Star 321', {exact: true}).waitFor()
  assert.equal(await page.locator('.hb-rank svg').count(), 10)
  await click('下一页')
  await page.getByText('github-day 项目 11', {exact: true}).waitFor()
  assert.equal(await page.locator('.hb-list article').count(), 6)
  assert.equal(await page.locator('.hb-rank svg').count(), 0)
  await click('周榜')
  await page.getByText('github-week 项目 1', {exact: true}).waitFor()

  await click('DSH 插件')
  await click('近期热门')
  await page.getByText('来源合计下载 552', {exact: true}).waitFor()
  await page.getByText('npm 官方 500 · 镜像 52；两者统计窗口不同', {exact:true}).waitFor()
  await page.getByText('来源暂时不可用；下方保留上次取得的内容。', {exact:true}).waitFor()
  await click('加入灵感并整理素材', page.locator('.hb-list article').first())
  await capture.getByRole('heading', {name:'AI 辅助整理为素材'}).waitFor()
  await click('返回灵感', capture)
  await click('关闭', capture)
  await click('新发现')
  await page.getByText('部分来源暂未取得，先展示已取得的内容', {exact:true}).waitFor()
  await page.locator('.hb-list article').first().getByText('帮助整理文章草稿', {exact:true}).waitFor()
  await page.locator('.hb-list article').first().getByText('目录收录 2026-11-25 18:00 北京时间', {exact:true}).waitFor()
  assert.equal(await page.locator('.hb-rank').count(), 0)
  assert.equal(await page.getByText('当前条件没有热点。').count(), 0)
  await click('Hacker News')
  await page.getByText('HN 发帖 2026-11-24 13:00 北京时间', {exact: true}).waitFor()
  await page.getByText('432 分 · 86 条评论', {exact: true}).waitFor()
  await click('AIHOT')
  await click('aihot 项目 1')
  const dialog = page.getByRole('dialog')
  await dialog.getByText(/报道时间 2026-11-25 18:00/).waitFor()
  assert.equal(await dialog.getByText(/原文发布 2026-11-20/).count(), 0, '不可把聚合事件页日期当作原帖日期')
  await click('报道一', dialog)
  await dialog.getByText(/原文发布 2026-11-20 15:25/).waitFor()
  await click('返回事件', dialog)
  await dialog.getByRole('button', {name:'报道一', exact:true}).waitFor()
  await click('关闭', dialog)
  assert.equal(modelCalls, 0, '浏览、分页和查看来源不应调用模型')
  const first = page.locator('.hb-list article').first()
  await click('用我的 AI 提炼一句话', first)
  await first.getByText('测试摘要', {exact: true}).waitFor()
  assert.equal(modelCalls, 1)

  // The archive drops HN entries older than 14 days. Only the display fixture needs a fixed date.
  const archivedAt = new Date()
  const needle = '矢量排版'
  for (const [key, count] of [['github-day', 12], ['aihot-news', 1], ['dsh-stars', 1], ['hn', 1]]) {
    const rows = makeRows(key, count).map(row => ({
      ...row, provider: key, summary: '关于' + needle + '的示例'
    }))
    await archiveHotBoard(instance.pool, key, rows, archivedAt)
    if (key === 'github-day') {
      await archiveHotBoard(instance.pool, 'github-week', [{...rows[0], rank:7}], archivedAt)
    }
  }
  const search = page.getByRole('searchbox', {name:'搜索已收录热点'})
  await search.fill(needle)
  await click('搜索')
  const filters = page.getByRole('group', {name:'筛选搜索来源'})
  await filters.getByRole('button', {name:'GitHub 趋势 · 12', exact:true}).waitFor()
  assert.equal(await page.locator('.hb-list article').count(), 10)
  assert.equal(await page.locator('.hb-rank').count(), 0)
  assert.equal(await page.getByRole('button', {name:'持续关注这个主题'}).count(), 0)
  await click('GitHub 趋势 · 12', filters)
  await page.getByRole('heading', {name:/12 条/}).waitFor()
  await click('下一页', page.getByRole('navigation', {name:'搜索结果分页'}))
  await page.getByText('第 2 / 2 页 · 共 12 条').waitFor()
  assert.equal(await page.locator('.hb-list article').count(), 2)
  for (const [label, board] of [['AIHOT','aihot-news'],['DSH 插件','dsh-stars'],['Hacker News','hn']]) {
    await click(label + ' · 1', filters)
    await page.locator('.hb-list article').getByRole('button', {name:board+' 项目 1'}).waitFor()
    await page.locator('.hb-list article mark').filter({hasText:needle}).first().waitFor()
  }
  await click('hn 项目 1')
  await dialog.getByRole('button', {name:'加入我的灵感'}).waitFor()
  await click('关闭', dialog)
  await click('返回榜单')
  await page.getByRole('button', {name:'aihot 项目 1', exact:true}).waitFor()
  assert.equal(await search.inputValue(), '')
  assert.equal(await page.getByRole('button',{name:/Tavily|临时来源|临时搜索/}).count(), 0)
  assert.equal(modelCalls, 1, '搜索、筛选与打开详情均无模型调用')
  const admin = await signIn('管理员')
  await admin.route('**/hotspots/boards/*', route => route.fulfill({json:{items:[], total:0, featuredCount:0}}))
  await nav(admin, '热点')
  await admin.getByRole('searchbox', {name:'搜索已收录热点'}).fill(needle)
  await click('搜索', admin)
  await click('持续关注这个主题', admin)
  assert.equal(await admin.getByRole('button', {name:'团队已关注', exact:true}).isDisabled(), true)
  await page.getByText('团队关注', {exact:true}).click()
  await click(needle, page.getByLabel('已关注主题'))
  await page.getByRole('heading', {name:/矢量排版.*15 条/}).waitFor()
  await readHotspots(instance.pool, 'github:demo/reader', true, async () => Response.json(
    Array.from({length: 12}, (_, i) => ({id: i + 1, name:'关注版本 '+(i+1),
      html_url:'https://github.com/demo/reader/releases/tag/'+i, published_at:asOf}))))
  await instance.pool.query(`INSERT INTO desk_feed_settings(team_id,query) VALUES('demo','github:demo/reader')
    ON CONFLICT(team_id) DO UPDATE SET query=excluded.query`)
  await page.getByText('团队关注', {exact:true}).click()
  await click('查看关注动态')
  await page.getByRole('heading', {name:'团队关注动态', exact:true}).waitFor()
  await page.getByRole('button', {name:'关注版本 1', exact:true}).waitFor()
  await click('下一页', page.getByRole('navigation', {name:'榜单分页'}))
  await page.getByRole('button', {name:'关注版本 11', exact:true}).waitFor()
  assert.equal(await page.locator('.hb-list article').count(), 2)
  await search.fill(needle)
  await click('搜索')
  await page.getByRole('heading', {name:/矢量排版.*15 条/}).waitFor()
  await page.setViewportSize({width: 390, height: 844})
  assert.ok(await page.locator('.hb-panel').evaluate(el => el.scrollWidth <= el.clientWidth + 1))
  console.log('通过：热点榜单与采集状态、四源搜索与过滤、十条分页、原榜星标、详情及仅在主动操作时调用模型。')
}, { hotCapture: { readSource: async () => ({ text: '固定测试原文', readBy: 'server' }) } })
