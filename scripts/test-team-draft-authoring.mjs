import assert from 'node:assert/strict'
import { fullCard } from './material-fixtures.mjs'
import { readFile } from 'node:fs/promises'
import { withTeamBrowser } from './team-browser-fixture.mjs'

const button = (scope, name) => scope.getByRole('button', { name, exact: true })
const clip = await readFile(new URL('../test/fixtures/publish-preview.mp4', import.meta.url))
const localName = 'team-media-preview-' + 'abcdef'.repeat(18) + '.mp4'

async function assertFits(container, message) {
  const widths = await container.evaluate(element => [element.clientWidth, element.scrollWidth])
  assert.ok(widths[1] <= widths[0] + 1, message + ' ' + widths.join(' / '))
}

await withTeamBrowser(async ({ instance, signIn, nav }) => {
  async function api(member, method, path, payload) {
    const response = await instance.app.inject({
      method, url: '/v1/teams/demo' + path, payload,
      headers: {
        authorization: 'Bearer ' + instance.tokens.find(item => item.id === member).token,
        ...(payload === undefined ? {} : {
          'content-type': Buffer.isBuffer(payload) ? 'application/octet-stream' : 'application/json'
        })
      }
    })
    assert.ok(response.statusCode < 300, method + ' ' + path + ' ' + response.body)
    return response.json()
  }
  const video = await api('测试成员乙', 'POST', '/files?name=source.mp4', clip)
  const notes = await api('测试成员乙', 'POST', '/files?name=notes.txt', Buffer.from('采访背景资料'))
  const style = (await api('测试成员甲', 'GET', '/styles')).items[0]
  await api('测试成员甲', 'PUT', '/preferences', { data: { styleId: style.id } })
  const first = await api('测试成员乙', 'POST', '/materials', fullCard('file', {
    title: '采访摘录', body: '来自采访的原话。', data: { attachments: [video, notes], materialUrl:'' }
  }))
  const second = await api('测试成员乙', 'POST', '/materials', fullCard('file', {
    title: '现场观察', body: '来自现场的观察。', data: { attachments: [video], materialUrl:'', card:{defaultUsage:'attachment'} }
  }))

  const page = await signIn('测试成员甲')
  page.setDefaultTimeout(12000)
  const modelRequests = []
  page.on('request', request => {
    if (request.method() === 'POST' && /\/generate$/.test(request.url())) modelRequests.push(request.url())
  })
  await nav(page,'一键创作')
  await button(page,'空白开始').click()
  const studio=page.getByRole('dialog',{name:'一键创作',exact:true})
  const title='采访手写稿'
  await studio.getByLabel('成品名称').fill(title)
  await studio.getByLabel('创作需求').fill('从采访原话整理一份稿件')
  await studio.getByLabel('创作类型').selectOption('copy')
  const writes={create:[],return:[]}
  for (const [name,pattern] of [['create','**/teams/demo/makings'],['return','**/makings/*/finalize']]) {
    await page.route(pattern,async route=>{
      const request=route.request()
      if (request.method()!=='POST') return route.continue()
      writes[name].push({key:request.headers()['idempotency-key'],body:request.postData()})
      if (writes[name].length>1) return route.continue()
      const committed=await route.fetch()
      assert.equal(committed.status(),200,await committed.text())
      await route.abort('failed')
    })
  }
  await button(studio,'开始').click()
  await studio.getByRole('alert').filter({hasText:/fetch|网络/i}).waitFor()
  await button(studio,'开始').click()
  await button(studio,'保存选材').click()
  const draft=page.getByRole('dialog',{name:'工作稿详情',exact:true})
  const body=draft.getByLabel('正文',{exact:true})
  const expectedBody='开头。'+second.body+'\n\n'+first.body+'结尾。'
  await body.fill(expectedBody)
  await draft.getByLabel('本稿风格').locator('option',{hasText:style.title}).waitFor({state:'attached'})
  assert.equal(await draft.getByLabel('本稿风格').inputValue(),style.id)
  await button(draft,'选用素材').click()
  const picker=draft.getByRole('group',{name:'从素材库选择'})
  await picker.getByRole('checkbox',{name:new RegExp(first.title)}).check()
  await picker.getByRole('checkbox',{name:new RegExp(second.title)}).check()
  await button(picker,'加入本次选材').click()
  const refs=draft.getByRole('group',{name:'本次选材'})
  for (const item of [first,second])
    await refs.locator('.tm-mat').filter({hasText:item.title}).getByLabel('素材用途').selectOption('attachment')
  assert.equal(await body.inputValue(),expectedBody)
  await page.setViewportSize({width:390,height:844})
  const uploader=button(draft.locator('.tm-record-paper'),'添加图片、视频或文件')
  const chooser=page.waitForEvent('filechooser')
  await uploader.click()
  await (await chooser).setFiles({name:localName,mimeType:'video/mp4',buffer:clip})
  const attachments=draft.getByRole('group',{name:'稿件附件'})
  const player=attachments.locator('video')
  await player.scrollIntoViewIfNeeded()
  await page.waitForFunction(()=>document.querySelector('.tm-record-paper video')?.videoWidth===16)
  const bounds=await player.boundingBox()
  assert.ok(bounds.width>=160 && bounds.height>=80 && bounds.x>=0 && bounds.x+bounds.width<=391)
  await assertFits(draft.locator('.tm-record-page'),'长文件名应在窄屏编辑区内换行')

  const finalize=button(draft,'回传成品')
  await finalize.click()
  await button(page.getByRole('dialog',{name:'登记帖子链接'}),'稍后登记').click()
  const lostResponse=draft.getByRole('alert').first()
  await lostResponse.waitFor()
  assert.match(await lostResponse.innerText(),/fetch|网络/i)
  await finalize.click()
  const artifact=page.getByRole('dialog',{name:'成品详情',exact:true})
  await artifact.getByText('已有最终作品',{exact:true}).first().waitFor()
  await button(page.getByRole('dialog',{name:'填写评价',exact:true}),'稍后填写').click()
  for (const attempts of Object.values(writes)) {
    assert.equal(attempts.length,2)
    assert.ok(attempts[0].key)
    assert.deepEqual(attempts[0],attempts[1])
  }
  const draftRows=(await api('测试成员甲','GET','/drafts')).items.filter(item=>item.title===title)
  const artifacts=(await api('测试成员甲','GET','/artifacts')).items.filter(item=>item.title===title)
  assert.equal(draftRows.length,1)
  assert.equal(artifacts.length,1)
  for (const saved of [...draftRows,...artifacts]) {
    assert.equal(saved.body,expectedBody)
    assert.equal(saved.data.styleId,style.id)
    assert.equal(saved.data.styleVersion,style.version)
    assert.deepEqual(saved.data.materials.map(ref=>[ref.id,ref.version,ref.usage]),[
      [first.id,first.version,'attachment'],[second.id,second.version,'attachment']])
  }
  assert.deepEqual(artifacts[0].data.attachments.map(file=>file.name),[localName,'source.mp4','notes.txt'])
  assert.equal(artifacts[0].kind,'video')
  assert.deepEqual((await api('测试成员甲','GET','/deliveries')).items,[])
  assert.deepEqual(modelRequests,[])

  await button(artifact,'关闭').click()
  await button(page,'AI 帮我做').click()
  await studio.getByLabel('成品名称').fill('离线时排队的创作')
  await studio.getByLabel('创作需求').fill('参考采访提纲')
  await studio.getByLabel('创作类型').selectOption('copy')
  await button(studio,'确认需求并开始').click()
  await button(studio,'保存选材').click()
  await button(studio,'手工填写方案').click()
  await studio.getByLabel('小标题（每行一条）').fill('开场')
  await button(studio,'添加规则落实').click()
  await studio.getByLabel('规则',{exact:true}).fill(style.title)
  await studio.getByLabel('如何落实',{exact:true}).fill('采用默认风格的开头。')
  await button(studio,'确认方案').click()
  await button(studio,'开始生成').click()
  await button(studio,'取消生成').waitFor()
  await button(studio,'关闭').click()
  await page.locator('.tm-library').getByText('离线时排队的创作',{exact:true}).click()
  await button(studio,'取消生成').click()
  await button(studio,'开始生成').waitFor()
  assert.equal(modelRequests.length,1)
},{pollHotspots:false})
console.log('一键创作编辑器：选材、窄屏视频、默认风格、丢回执重试与离线任务恢复均已验证。')
