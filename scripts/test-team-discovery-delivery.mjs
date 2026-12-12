import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { readZipEntries } from '../service/zip-read.ts'
import { fillMaterialCard, seedHotItems, withTeamBrowser } from './team-browser-fixture.mjs'
import { fakeMakingNode, slide } from './team-making-fixture.mjs'
import { fullCard } from './material-fixtures.mjs'

const button = (scope, name) => scope.getByRole('button', { name, exact: true })
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jmZ0AAAAASUVORK5CYII=', 'base64')
const hotspot = { id: 'ppt-hot', provider: '测试来源', source: '测试来源', title: '中文 PPT 版式案例',
  url: 'http://127.0.0.1:9/ppt', summary: '结论可放在封面上。' }
const materialTitle = '封面先写结论'
const workTitle = '中文 PPT 联动验收'

await withTeamBrowser(async ({ instance, signIn, nav, directory }) => {
  await seedHotItems(instance.pool, [hotspot])
  const [memberC, memberD] = await Promise.all([signIn('测试成员丙'), signIn('测试成员丁')])
  for (const page of [memberC, memberD]) page.setDefaultTimeout(15000)
  const token = member => instance.tokens.find(row => row.id === member).token
  async function api(member, method, path, payload, code = 200) {
    const response = await instance.app.inject({ method, url: '/v1/teams/demo' + path, payload,
      headers: { authorization: 'Bearer ' + token(member) } })
    assert.equal(response.statusCode, code, response.body)
    return response.json()
  }
  await memberC.route('**/hotspots/boards/*', route => route.fulfill({ json: { items: [hotspot], total: 1 } }))
  await nav(memberC, '热点')
  await button(memberC, hotspot.title).click()
  const owner = memberC.getByRole('dialog')
  const notes = owner.getByRole('group', { name: '热点笔记' })
  await notes.getByLabel('笔记草稿').fill('正文只保留一条总判断。')
  await notes.getByText('草稿已保存，仅自己可见').waitFor()
  await button(notes, '完成笔记').click()
  await notes.getByText('正文只保留一条总判断。', { exact: true }).waitFor()
  await button(owner, '加入灵感并整理素材').click()
  await button(owner, '从灵感手工填写').click()
  const candidate = owner.getByRole('group', { name: '候选素材 1' })
  await candidate.getByLabel('素材名称').fill(materialTitle)
  await candidate.getByLabel('适用场景与具体做法').fill('内容很多时，封面只保留一个可核对结论。')
  await fillMaterialCard(candidate,'experience')
  await candidate.getByLabel('发布这条素材').check()
  await owner.getByRole('button', { name: /确认发布已选素材/ }).click()
  await owner.getByText('已保存 · ' + materialTitle, { exact: true }).waitFor()
  await button(owner, '返回灵感').click()
  await button(owner, '关闭').click()
  const no = await api('测试成员丙','POST','/materials',fullCard('experience',{ title:'无关的经验',body:'不参与本次方案的正文。' }))
  const template = await api('测试成员丙','POST','/materials',fullCard('template',{
    title:'在线编辑模板',body:'打开获取入口后复制为团队副本。',
    data:{materialUrl:'https://example.test/templates/report.pptx'}
  }))
  const seen = []
  const model=await fakeMakingNode(instance,'测试成员丁',{calls:seen,respond(_task,input){
    if (input?.system.includes('{format,alternatives[],known:') && input.evidence[0].text.includes('PPT'))
      return {format:'slides',alternatives:[],known:{pages:{value:'3页',evidence:'E1'}},missing:[]}
    if (input?.system.includes('{items:[{id,role,reason}]}') && JSON.parse(input.evidence[0].text).format==='slides') {
      const row=JSON.parse(input.evidence[1].text).find(entry=>entry.title===materialTitle)
      return {items:[{id:row.id,role:'instruction',reason:'本次汇报封面先呈现核心判断。'}]}
    }
    if (input?.system.includes('{slides:[{title,bullets')) {
      const files=JSON.parse(input.evidence[1].text).files
      return {slides:Array.from({length:3},(_,index)=>slide({title:index===0?'模型建议的标题':'说明 '+index,
        assets:index===0?[files[0].id]:[]}))}
    }
    if (input?.system.includes('{text:"纯文本正文"}')) return {text:'团队可以在新版工作台复用资料。'}
  }})
  try {
    await nav(memberD,'一键创作')
    await button(memberD,'AI 帮我做').click()
    const creative=memberD.getByRole('dialog',{name:'一键创作',exact:true})
    await creative.getByLabel('成品名称').fill(workTitle)
    await creative.getByLabel('创作需求').fill('给团队做3页中文 PPT，结论先行，必须用公司模板。')
    await creative.getByLabel('添加文件').setInputFiles({name:'测试成员丁私有原图.png',mimeType:'image/png',buffer:png})
    await creative.getByText('测试成员丁私有原图.png',{exact:true}).waitFor()
    await button(creative,'分析创作需求').click()
    await creative.getByRole('group',{name:'需求卡'}).waitFor()
    assert.equal(await creative.getByLabel('创作类型').inputValue(),'slides')
    await creative.getByLabel('本次必须使用可编辑模板').check()

    const lost = []
    const route = '**/teams/demo/makings'
    await memberD.route(route,async interception => {
      if (interception.request().method() !== 'POST') return interception.continue()
      lost.push(interception.request().headers()['idempotency-key'])
      if (lost.length === 1) {
        assert.equal((await interception.fetch()).status(),200)
        return interception.abort('failed')
      }
      return interception.continue()
    })
    await button(creative,'确认需求并开始').click()
    await creative.getByRole('alert').waitFor()
    await nav(memberC,'成品')
    await memberC.getByText(workTitle,{exact:true}).click()
    await owner.getByText('尚未回传',{exact:true}).first().waitFor()
    assert.equal(await button(owner,'回传成品').count(),0)
    const {items: records} = await api('测试成员丙','GET','/artifacts')
    const work = records.find(row => row.title === workTitle)
    assert.equal(work.data.materials.length,0)
    await api('测试成员丙','GET','/makings/' + work.id,undefined,403)
    await button(owner,'关闭').click()
    await button(creative,'确认需求并开始').click()
    await button(creative,'推荐素材').click()
    await creative.getByText('本次汇报封面先呈现核心判断。',{exact:true}).waitFor()
    assert.deepEqual(lost,[lost[0],lost[0]])
    await memberD.unroute(route)
    await creative.getByRole('checkbox',{name:new RegExp(materialTitle)}).check()
    await button(creative,'查看全部素材').click()
    await creative.getByRole('checkbox',{name:/在线编辑模板/}).check()
    await button(creative,'收起全部素材').click()
    assert.ok(await creative.getByRole('checkbox',{name:new RegExp(materialTitle)}).isChecked())
    await button(creative,'保存选材').click()
    await button(creative,'用 AI 准备方案').click()
    const deck=creative.getByRole('group',{name:'逐页大纲',exact:true})
    const first=deck.getByLabel('页面标题',{exact:true}).first()
    await first.waitFor({timeout:40000})
    const prepared=JSON.parse(seen.find(item=>item.input?.system.includes('{slides:[{title,bullets')).input.evidence[1].text)
    assert.ok(prepared.groups.templates.some(item=>item.id===template.id))
    assert.ok(!prepared.groups.rules.some(item=>item.id===no.id))
    await api('测试成员丙','GET','/files/'+prepared.files[0].id,undefined,404)
    await first.fill('人工修改后的封面标题')
    await button(creative,'确认方案').click()
    await button(creative,'下载接管包').waitFor()
    const [download] = await Promise.all([memberD.waitForEvent('download'),button(creative,'下载接管包').click()])
    const zip = join(directory,'浏览器实际下载.zip')
    await download.saveAs(zip)
    const entries=readZipEntries(await readFile(zip),()=>true)
    assert.ok(entries,'浏览器下载的制作包必须是可读取的 ZIP')
    assert.match(entries.get('03-制作方案.md').toString('utf8'),/人工修改后的封面标题/)
    assert.match(entries.get('templates/模板说明.md').toString('utf8'),/https:\/\/example.test\/templates\/report.pptx/)
    assert.deepEqual(entries.get('assets/delivery/001-测试成员丁私有原图.png'),png)
    await button(memberD.getByRole('dialog',{name:'登记帖子链接'}),'稍后登记').click()
    await memberD.context().grantPermissions(['clipboard-read','clipboard-write'])
    await button(creative,'复制启动提示词').click()
    assert.equal((await memberD.evaluate(()=>navigator.clipboard.readText())).replace(/\r\n/g,'\n').trim(),
      entries.get('01-启动提示词.md').toString('utf8').trim())
    await button(creative,'回传成品').click()
    const editor = memberD.getByRole('dialog',{name:'成品详情'})
    const returned = editor.getByRole('group',{name:'回传成品',exact:true})
    await returned.getByRole('group',{name:'最终作品文件'}).getByLabel('选择文件')
      .setInputFiles({name:'最终作品.png',mimeType:'image/png',buffer:png})
    await returned.getByText('最终作品.png',{exact:true}).waitFor()
    await returned.getByRole('group',{name:'制作包（可选）'}).getByLabel('选择文件').setInputFiles(zip)
    await returned.getByText('浏览器实际下载.zip',{exact:true}).waitFor()
    await returned.getByText(/将随制作包公开的文件/).click()
    await returned.getByText('01-启动提示词.md',{exact:true}).waitFor()
    await button(returned,'保存回传').click()
    await button(memberD.getByRole('dialog',{name:'填写评价',exact:true}),'稍后填写').click()
    await editor.getByText('已有最终作品',{exact:true}).first().waitFor()
    await memberC.reload()
    await memberC.locator('nav').waitFor()
    await nav(memberC,'成品')
    await memberC.getByText(workTitle,{exact:true}).click()
    const [packageDownload] = await Promise.all([
      memberC.waitForEvent('download'),
      owner.getByRole('link',{name:/下载成员上传的制作包/}).click()
    ])
    assert.ok(await packageDownload.path())
    await owner.getByLabel('写评论').fill('测试成员丙：封面可以继续沿用。')
    await button(owner,'发表评论').click()
    await owner.getByText('测试成员丙：封面可以继续沿用。',{exact:true}).waitFor()
    await api('测试成员丙','PATCH','/artifacts/' + work.id + '/handoff',{version:2,body:'伪造修改'},403)

    await memberD.context().route('https://x.com/compose/post', request => request.fulfill({body:'模拟平台发布入口'}))
    await button(editor,'去平台发布').click()
    const [popup] = await Promise.all([memberD.waitForEvent('popup'),editor.getByRole('link',{name:'在浏览器打开平台'}).click()])
    await popup.waitForLoadState()
    assert.equal(popup.url(),'https://x.com/compose/post')
    await popup.close()
    assert.equal((await instance.pool.query('SELECT 1 FROM desk_deliveries')).rowCount,0)
    await button(editor,'已发布').click()
    const registration=memberD.getByRole('dialog',{name:'登记帖子链接',exact:true})
    await registration.getByLabel('平台',{exact:true}).selectOption('x')
    await registration.getByLabel('帖子链接').fill('https://example.test/posts/review')
    await button(registration,'保存发布登记').click()
    await registration.getByText('已保存发布登记',{exact:true}).waitFor()
    await button(registration,'完成登记').click()
    await editor.getByRole('link',{name:'X · 打开帖子'}).waitFor()
    const ranked = (await api('测试成员丙','GET','/materials?library=1')).items
    assert.equal(ranked.find(row => row.title === materialTitle).materialUses,1)
    assert.equal(ranked.find(row => row.id === template.id).materialUses,1)
    assert.equal(ranked.find(row => row.id === no.id).materialUses,0)
    await button(editor,'关闭').click()
    await nav(memberD,'一键创作')
    await button(memberD,'AI 帮我做').click()
    await creative.getByLabel('成品名称').fill('直接定稿的团队文案')
    await creative.getByLabel('创作类型').selectOption('copy')
    await creative.getByLabel('创作需求').fill('写一段通知给团队成员。')
    await button(creative,'确认需求并开始').click()
    await button(creative,'保存选材').click()
    await button(creative,'用 AI 准备方案').click()
    await creative.getByLabel('方案标题').waitFor()
    await button(creative,'确认方案').click()
    await button(creative,'开始生成').click()
    await button(memberD.getByRole('dialog',{name:'登记帖子链接'}),'稍后登记').click()
    const draft=memberD.getByRole('dialog',{name:'工作稿详情'})
    const copyText='成员手工修订后的通知。\n第二段保留原有换行。'
    await draft.getByLabel('正文',{exact:true}).fill(copyText)
    await button(draft,'复制正文').click()
    assert.equal((await memberD.evaluate(()=>navigator.clipboard.readText())).replace(/\r\n/g,'\n'),copyText)
    await button(draft,'回传成品').click()
    await button(memberD.getByRole('dialog',{name:'填写评价',exact:true}),'稍后填写').click()
    await editor.getByLabel('正文',{exact:true}).waitFor()
    assert.equal(await editor.getByLabel('正文',{exact:true}).inputValue(),copyText)
    console.log('测试成员丙和测试成员丁：热点笔记 → 素材 → 推荐与手选 → 一键制作丢回执恢复 → 修改确认并下载 → 回传 → 下载评论 → 发布登记。')
  } finally { model.stop() }
}, { members: ['测试成员丙','测试成员丁','管理员'] })
