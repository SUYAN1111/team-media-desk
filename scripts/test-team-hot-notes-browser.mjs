import assert from 'node:assert/strict'
import { setTimeout as pause } from 'node:timers/promises'
import { seedHotItems, withTeamBrowser } from './team-browser-fixture.mjs'
import { startWorkNode } from '../src/work-model-node.js'

const button = (where, name) => where.getByRole('button', { name, exact: true })
const story = {
  id: 'ppt-hotspot', title: '中文 PPT 版式案例', provider: '测试来源', source: '测试来源',
  summary: '案例提供一张公开的封面参考。', url: 'http://127.0.0.1:9/ppt-layout'
}
const second = { ...story, id:'other-story', title:'另一条热点', url:'http://127.0.0.1:9/other-story' }
const image = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jmZ0AAAAASUVORK5CYII='
const visual = { ...story, id:'image-story', title:'只提供截图的案例', url:'https://example.test/story',
  image:'https://example.test/cover.png' }
await withTeamBrowser(async ({ instance, signIn, nav }) => {
  await seedHotItems(instance.pool, [story, second, visual])
  const [memberC, memberD] = await Promise.all([signIn('测试成员丙'), signIn('测试成员丁')])
  const token = user => instance.tokens.find(row => row.id === user).token
  const get = async (user, path) => {
    const route = await instance.app.inject({ method: 'GET', url: '/v1/teams/demo' + path,
      headers: { authorization: 'Bearer ' + token(user) } })
    assert.equal(route.statusCode, 200, route.body)
    return route.json()
  }
  let inputs, imageInputs
  const model = await startWorkNode({
    userId: '测试成员丙', teamId: 'demo', sessionId: 's', workspaceId: 'w', active: () => true,
    runtime: {
      identity: async () => '测试成员丙', generation: () => 1, validSession: () => true,
      capabilities: async () => ({ text: true, vision: true, image: false, model: '热点测试节点' }),
      async run(task) {
        const { system, user } = task.payload.prompts
        if (system.includes('建议整理成哪几类素材')) {
          inputs = JSON.parse(user.split('\n参数：')[0].slice('资料：'.length))
          imageInputs = task.payload.images
          return { text: JSON.stringify({ summary:{text:'摘要表明封面可作参考，不能据此判断正文版式。',evidence:['E2']},
            category:'作品案例',howToGet:[],highlights:[],directionFit:[],notFitFor:[],suggestedMaterialKinds:[] }) }
        }
        return { text: JSON.stringify({ summary: '测试整理', outline: '先读来源\n标记原话\n核对例子', tags: [] }) }
      }
    },
    request: async (url, options) => {
      const r = await instance.app.inject({ method: 'POST', url, headers: { ...options.headers,
        authorization: 'Bearer ' + token('测试成员丙') }, payload: options.body })
      return new Response(r.body, { status: r.statusCode })
    }
  })
  try {
    await model.ready()
    const result = await instance.app.inject({ method:'POST', url:'/v1/teams/demo/hotspots/analysis',
      headers:{ authorization:'Bearer '+token('测试成员丙'), 'idempotency-key':'image-analysis' }, payload:{ref:visual} })
    assert.equal(result.statusCode,202,result.body)
    let operation
    for (let attempt = 0; attempt < 100; attempt++) {
      operation = await get('测试成员丙', '/operations/' + result.json().operationId)
      if (!['pending', 'running'].includes(operation.status)) break
      await pause(200)
    }
    assert.equal(operation.result?.basis,'含配图',JSON.stringify(operation))
    assert.equal(inputs.find(input => input.id === 'E4').text,'已提供配图')
    assert.equal(imageInputs[0].image_url.url,image)
    await memberC.route('**/hotspots/boards/*', route => route.fulfill({ json: { items: [story, second], total: 2 } }))
    await nav(memberC, '热点')
    await button(memberC, story.title).click()
    const dialog = memberC.getByRole('dialog')
    const notes = dialog.getByRole('group', { name: '热点笔记' })
    await button(notes, 'AI 辅助分析热点').click()
    await notes.getByText('摘要表明封面可作参考，不能据此判断正文版式。').waitFor({ timeout: 40000 })
    assert.equal(inputs.find(input => input.id === 'E2').text, story.summary)
    assert.equal((await get('测试成员丙', '/ideas')).items.length, 0)
    const writes = []
    let fail = true
    await memberC.route('**/hotspots/idea-notes', async route => {
      if (route.request().method() !== 'POST') return route.continue()
      writes.push(route.request().headers()['idempotency-key'])
      if (fail) return route.fulfill({status:503,json:{error:'模拟保存失败'}})
      await route.continue()
    })
    await notes.getByLabel('笔记草稿').fill('离开详情时的原文')
    await button(dialog,'关闭').click()
    await memberC.waitForTimeout(800)
    assert.equal(writes.length,1,'关闭时应立即写出草稿')
    fail = false
    await button(memberC, story.title).click()
    await notes.getByLabel('笔记草稿').waitFor()
    assert.equal(await notes.getByLabel('笔记草稿').inputValue(),'离开详情时的原文')
    await notes.getByText('草稿已保存，仅自己可见').waitFor()
    assert.deepEqual(writes,[writes[0],writes[0]],'重试同一笔草稿')
    const [originalIdea] = (await get('测试成员丙', '/ideas')).items
    const notePath = '/ideas/' + originalIdea.id + '/hot-notes'
    const [originalNote] = (await get('测试成员丙', notePath)).items
    const otherWindow = await signIn('测试成员丙')
    const remoteText = '另一个窗口保存的原文'
    const localText = '本窗口尚未提交的原文'
    const remote = await otherWindow.request.patch(instance.origin + '/team-media-desk/api/v1/teams/demo' +
      notePath + '/' + originalNote.id, {data:{version:originalNote.version, draft:remoteText}})
    assert.equal(remote.status(), 200, await remote.text())
    const conflict = memberC.waitForResponse(response => response.request().method() === 'PATCH' && response.status() === 409)
    await notes.getByLabel('笔记草稿').fill(localText)
    await conflict
    await notes.getByText(remoteText, {exact:true}).waitFor({timeout:5000})
    await button(dialog, '关闭').click()
    const closedEdit = await otherWindow.request.patch(remote.url(), {data:{
      version:originalNote.version + 1, draft:'详情关闭期间的新版本'
    }})
    assert.equal(closedEdit.status(), 200)
    await button(memberC, story.title).click()
    await notes.getByText('详情关闭期间的新版本', {exact:true}).waitFor({timeout:5000})
    assert.equal(await notes.getByLabel('笔记草稿').inputValue(), localText)
    const retry = memberC.waitForResponse(response => response.request().method() === 'PATCH' && response.url().endsWith(originalNote.id))
    await button(notes, '保留本地草稿并重试').click()
    const resolved = await retry
    assert.equal(resolved.status(), 200)
    assert.equal(resolved.request().postDataJSON().version, originalNote.version + 2)
    await notes.getByText('草稿已保存，仅自己可见').waitFor()
    assert.equal((await get('测试成员丙', notePath)).items[0].draft, localText)
    const newer = await otherWindow.request.patch(remote.url(), {data:{version:originalNote.version + 3,draft:remoteText}})
    assert.equal(newer.status(), 200)
    await notes.getByLabel('笔记草稿').fill('改用远端前的本地草稿')
    await notes.getByText(remoteText, {exact:true}).waitFor()
    await button(notes, '使用另一窗口的版本').click()
    assert.equal(await notes.getByLabel('笔记草稿').inputValue(), remoteText)
    assert.equal((await get('测试成员丙', notePath)).items[0].version, originalNote.version + 4)
    await otherWindow.close()
    await button(notes,'AI 辅助分析热点').click()
    await notes.getByText('摘要表明封面可作参考，不能据此判断正文版式。').waitFor()
    await notes.getByLabel('笔记草稿').fill('把结论放在首屏。')
    await button(notes, '加入我的笔记').click()
    await notes.getByText('草稿已保存，仅自己可见').waitFor()
    const idea = (await get('测试成员丙', '/ideas')).items[0]
    assert.ok(idea)
    const path = '/ideas/' + idea.id + '/hot-notes'
    assert.deepEqual((await get('测试成员丁', path)).items, [])
    await button(notes, '完成笔记').click()
    const published = '把结论放在首屏。\n\n摘要表明封面可作参考，不能据此判断正文版式。'
    await notes.getByText(/把结论放在首屏。/).waitFor()
    assert.equal((await get('测试成员丁', path)).items[0].body, published)
    await button(dialog, '关闭').click()
    await button(memberC, story.title).click()
    await button(notes, '编辑或改公开范围').click()
    await notes.getByLabel('完成后的可见范围').selectOption('private')
    await button(notes, '保存可见范围').click()
    await notes.getByText('仅自己可见', { exact: false }).first().waitFor()
    assert.deepEqual((await get('测试成员丁', path)).items, [])
    await notes.getByLabel('完成后的可见范围').selectOption('public')
    await button(notes, '保存可见范围').click()
    await notes.getByText('测试成员丙 · 随灵感公开', { exact: true }).waitFor()
    await nav(memberD, '灵感')
    await memberD.getByLabel('灵感板').selectOption('测试成员丙')
    await memberD.getByText(story.title, { exact: true }).first().click()
    const across = memberD.getByRole('dialog').getByRole('group', { name: '热点笔记' })
    await across.getByText(/把结论放在首屏。/).waitFor()
    assert.equal(await across.getByLabel('笔记草稿').count(), 0)
    await button(dialog,'关闭').click()
    await button(memberC,second.title).click()
    const beforeSwitch = writes.length
    await notes.getByLabel('笔记草稿').fill('切换热点前的原文')
    await button(dialog,'关闭').click()
    await button(memberC,story.title).click()
    assert.equal(await notes.getByLabel('笔记草稿').inputValue(),'')
    await button(dialog,'关闭').click()
    await button(memberC,second.title).click()
    await notes.getByText('草稿已保存，仅自己可见').waitFor()
    assert.equal(await notes.getByLabel('笔记草稿').inputValue(),'切换热点前的原文')
    assert.equal(writes.length,beforeSwitch+1)
    console.log('浏览器双成员通过：分析预览、追加原话、自动留存、可见范围往返和同事只读。')
  } finally { model.stop() }
}, { members: ['测试成员丙', '测试成员丁', '管理员'], hotCapture: {
  readSource: async () => ({ text: '', readBy: '' }),
  readImage: async url => {
    assert.equal(url, 'https://example.test/cover.png')
    return image
  }
} })
