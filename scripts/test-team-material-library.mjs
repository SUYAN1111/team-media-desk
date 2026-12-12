import assert from 'node:assert/strict'
import { fillMaterialCard, openBlankCopy, seedHotItems, withTeamBrowser } from './team-browser-fixture.mjs'
import { writeCoreVersion } from '../service/core.ts'
import { harvestPreview } from '../src/harvest.js'
import { startWorkNode } from '../src/work-model-node.js'
import { setTimeout as pause } from 'node:timers/promises'
import { fullCard } from './material-fixtures.mjs'

const button = (scope, name) => scope.getByRole('button', { name, exact: true })
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jmZ0AAAAASUVORK5CYII=', 'base64')
const feedbackText = '我用五页中文 PPT 测试，长标题有两页换行。'
const skillUrl = 'https://github.com/example/layout-skill'
const captured = []
let answered = 0
const organizedTrial = '测试成员甲使用五页中文 PPT 时，长标题有两页换行。可先检查标题区宽度。'
const previewed = []
const sourceText = '先安装桌面编辑器，再导入可编辑的演示模板。'
const details = user => JSON.parse(user.split('\n参数：')[0].slice('资料：'.length))
const tasks = (kind) => captured.filter(call=>call.system.includes('kinds 阶段') &&
  call.system.includes(kind==='kinds' ? '{candidates:[{kind,evidence}]}' : '字段名:{value,evidence}'))

await withTeamBrowser(async ({ instance, signIn, nav }) => {
  const token = user => instance.tokens.find(member => member.id === user).token
  async function api(user, method, path, payload, status = 200, key) {
    const result = await instance.app.inject({
      method, url: '/v1/teams/demo' + path, payload,
      headers: {
        authorization: 'Bearer ' + token(user),
        ...(payload === undefined ? {} : { 'content-type': Buffer.isBuffer(payload) ? 'application/octet-stream' : 'application/json' }),
        ...(key ? { 'idempotency-key': key } : {})
      }
    })
    assert.equal(result.statusCode, status, method + ' ' + path + ' ' + result.body)
    return result.headers['content-type']?.includes('application/json') ? result.json() : result.rawPayload
  }
  async function operation(path, body, key) {
    const started = await api('测试成员乙','POST',path,body,202,key)
    for (let count = 0; count < 120; count++) {
      const state = await api('测试成员乙','GET','/operations/'+started.operationId)
      if (state.status === 'done') return state.result
      assert.equal(state.status,'running',JSON.stringify(state))
      await pause(200)
    }
    assert.fail('素材辅助操作未完成')
  }
  const [memberB, memberA] = await Promise.all([signIn('测试成员乙'), signIn('测试成员甲')])
  for (const page of [memberB, memberA]) page.setDefaultTimeout(15000)
  const owner = memberB.getByRole('dialog')
  const reader = memberA.getByRole('dialog')
  const privateSource = 'http://127.0.0.1:9/ppt'
  const first = await api('测试成员乙', 'POST', '/files?name=分析图.png', png)
  const second = await api('测试成员乙', 'POST', '/files?name=示例图.png', png)
  const hidden = await api('测试成员甲', 'POST', '/files?name=未分享.png', png)
  await api('测试成员乙', 'PUT', '/hotspots/note', { url: privateSource, body: '只有测试成员乙能见到的记录' })
  await api('测试成员甲', 'PUT', '/hotspots/note', { url: privateSource, body: '测试成员甲的私人笔记' })
  await seedHotItems(instance.pool, [{ id:'ppt', provider:'测试榜单', url:privateSource,
    title:'中文 PPT 排版灵感', summary:'原链接只在本地测试中失效' }])
  const savedIdea = (await api('测试成员乙', 'POST', '/hotspots/capture', {
    ref:{ provider:'测试榜单', id:'ppt', url:privateSource }
  }, 200, 'ppt-capture')).idea
  const idea = await api('测试成员乙', 'PATCH', '/ideas/' + savedIdea.id, {
    version:savedIdea.version, title:savedIdea.title, body:'链接、笔记和两张截图。\n'+skillUrl, data:{ attachments:[first, second] }
  })
  // An existing pre-template record cannot be created by today's publishing API.
  const legacy = await instance.pool.query(
    `INSERT INTO desk_records(team_id,id,kind,subtype,author_id,title,body,data)
     VALUES ('demo','legacy-image','material','image','测试成员乙','原图资料','旧图预览',$1) RETURNING *`,
    [JSON.stringify({ attachments: [first] })])
  const old = await writeCoreVersion(instance.pool, legacy.rows[0])
  await memberB.context().grantPermissions(['clipboard-read', 'clipboard-write'])
  await nav(memberB, '素材')
  await memberB.setViewportSize({ width: 1280, height: 900 })
  const prompt = '把标题改为一个结论。\n保留 {{主题}} 和 {{结论}}。\n'
  const manual = [
    ['prompt', '可复制提示词', '可复制的提示词正文', prompt],
    ['experience', '最简窍门', '适用场景与具体做法', '做复盘 PPT 时，每页标题写成一个结论。'],
    ['template', '可编辑模板', '适用场景与替换位置', '复盘时换掉封面标题。'],
    ['file', '产品照片', '文件用途', '引用产品外观。'],
    ['skill', '手工分享的 Skill', 'Skill 用途与基本用法', '提供草稿，按说明运行，交付可编辑 PPT。', skillUrl + '-manual'],
    ['plugin', '版式工具', '获取方式与开始步骤', '在桌面编辑器中打开工具进行标题检查。', 'https://example.org/tool'],
    ['workflow', '两步排版工作流', '输入、步骤与交付', '输入草稿。先改标题，再由作者确认，最后交付 PPT。']
  ]
  for (const [kind, title, label, body, url] of manual) {
    await memberB.getByRole('button', { name: /新建素材/ }).click()
    await owner.getByLabel('类型', { exact: true }).selectOption(kind)
    await owner.getByLabel('标题', { exact: true }).fill(title)
    if (kind === 'prompt') {
      await button(owner, '发布').click()
      await owner.getByText('请贴上可复制的提示词正文', { exact: true }).waitFor()
    }
    await owner.getByLabel(label, { exact: true }).fill(body)
    if (url) await owner.getByLabel('获取链接或来源网址',{exact:true}).fill(url)
    if (kind === 'file' || kind === 'template') {
      await owner.locator('input[type=file]').setInputFiles({ name: kind === 'template' ? '模板截图.png' : '产品图.png',
        mimeType: 'image/png', buffer: png })
      await owner.getByRole('link', { name: kind === 'template' ? '模板截图.png' : '产品图.png' }).first().waitFor()
      if (kind === 'template') {
        await fillMaterialCard(owner,kind)
        await button(owner, '发布').click()
        await owner.getByText(/成品截图可存为文件素材/).waitFor()
        await owner.getByRole('button', { name: '移除', exact: true }).click()
        await owner.getByLabel('获取链接或来源网址',{exact:true}).fill('https://example.org/template.pptx')
      }
    }
    if (kind!=='template') await fillMaterialCard(owner,kind,kind==='file'?{card:{defaultUsage:'attachment'}}:{})
    await button(owner, '发布').click()
    await owner.waitFor({ state: 'hidden' })
    await memberB.getByText(title, { exact: true }).waitFor()
  }
  await memberB.getByText('可复制提示词', { exact: true }).click()
  await button(owner, '复制提示词正文').click()
  // The Windows clipboard translates LF to CRLF. The stored prompt retains the exact original text.
  assert.equal((await memberB.evaluate(() => navigator.clipboard.readText())).replace(/\r\n/g, '\n'), prompt)
  await button(owner, '关闭').click()
  const created = (await api('测试成员乙', 'GET', '/materials?library=1')).items.filter(row => row.data.materialTemplate)
  assert.equal(created.length, 7)
  assert.equal(created.find(row => row.kind === 'prompt').body, prompt)
  const textIdea = await api('测试成员乙', 'POST', '/ideas', {
    title: '纯文字排版技巧', body: '两条可单独使用的经验。', kind: 'note'
  })
  await api('测试成员甲', 'POST', '/materials', fullCard('skill', {
    title: '已有版式 Skill', body: '已有用法，保持原样。',
    data: { materialUrl: skillUrl }
  }))
  await api('测试成员乙', 'POST', '/ideas/' + idea.id + '/material-suggestions', { version: idea.version, imageIds: [hidden.id] }, 403)
  await api('测试成员乙', 'GET', '/files/' + hidden.id, undefined, 404)
  await instance.pool.query("INSERT INTO teams(id,name) VALUES('outside','隔离团队')")
  await instance.pool.query(`INSERT INTO desk_records(team_id,id,kind,author_id,title,subtype)
    VALUES('outside','outside-idea','idea','外部成员','别的团队灵感','note')`)
  await api('测试成员乙', 'POST', '/ideas/outside-idea/material-suggestions', { version: 1 }, 404)
  await api('测试成员乙', 'POST', '/materials', { materialTemplate: true, title: '伪造出处', kind: 'experience',
    body: '借阅别的团队', ideaSource: { id: 'outside-idea', version: 1 } }, 404)

  await nav(memberB, '灵感')
  await button(memberB, '切到规则排').click()
  await memberB.getByText(textIdea.title, { exact: true }).click()
  await button(owner, 'AI 辅助整理为素材').click()
  assert.equal(await owner.getByRole('group', { name: '来源图片' }).count(), 0)
  for (const [index, title, text] of [[1, '统一对齐', '将标题和左边缘对齐。'], [2, '限制行数', '标题控制在两行内。']]) {
    await button(owner, '从灵感手工填写').click()
    const item = owner.getByRole('group', { name: '候选素材 ' + index })
    await item.getByLabel('素材名称').fill(title)
    await item.getByLabel('适用场景与具体做法').fill(text)
    await fillMaterialCard(item,'experience')
    await item.getByLabel('发布这条素材').check()
  }
  await owner.getByRole('button', { name: /确认发布已选素材.*2/ }).click()
  await owner.getByText('已保存 · 限制行数', { exact: true }).waitFor()
  const fromText = (await api('测试成员甲', 'GET', '/materials?category=experience&library=1')).items
    .filter(item => item.data.ideaSource?.id === textIdea.id)
  assert.deepEqual(fromText.map(item => item.title).sort(), ['统一对齐', '限制行数'].sort())
  await button(owner, '返回灵感').click()
  await button(owner, '关闭').click()

  await memberB.getByText(idea.title, { exact: true }).first().click()
  await button(owner, 'AI 辅助整理为素材').click()
  await button(owner, '用我的 AI 提议候选').click()
  await owner.getByRole('alert').getByText(/等待本人模型/).waitFor()
  await button(owner, '从灵感手工填写').click()
  const manualCandidate = owner.getByRole('group', { name: '候选素材 1' })
  await manualCandidate.getByLabel('素材名称').fill('保留这段未保存的输入')
  const suggestionRoute = '**/material-suggestions'
  await memberB.route(suggestionRoute, route => route.fulfill({ status: 504, json: { error: '个人 AI 响应超时' } }))
  await button(owner, '用我的 AI 提议候选').click()
  await owner.getByText('个人 AI 响应超时', { exact: true }).waitFor()
  assert.equal(await manualCandidate.getByLabel('素材名称').inputValue(), '保留这段未保存的输入')
  await memberB.unroute(suggestionRoute)
  memberB.once('dialog', event => event.accept())
  await button(owner, '返回灵感').click()
  assert.equal((await api('测试成员乙', 'GET', '/ideas/' + idea.id)).body, idea.body)

  const startModel = vision => startWorkNode({
    userId: '测试成员乙', teamId: 'demo', sessionId: 's', workspaceId: 'w', active: () => true,
    runtime: {
      identity: async () => '测试成员乙', generation: () => 1, validSession: () => true,
      capabilities: async () => ({ text: true, vision, image: false, model: '素材模拟节点' }),
      async run(task) {
        const { system, user } = task.payload.prompts
        captured.push({ system, user, images: task.payload.images })
        const mark = value => ({value,evidence:'E1',status:'ai'})
        let result
        if (system.includes('{candidates:[{kind,evidence}]}')) {
          answered = 0
          result = {candidates:['skill','experience','experience'].map(kind=>({kind,evidence:'E1'}))}
        } else if (system.includes('kinds 阶段')) {
          // Fields are asked one kind at a time, in the order the kinds step returned them.
          result = {candidates:[[
            { kind:'skill',fields:{title:mark('中文 PPT 排版 Skill'),body:mark('打开项目说明，提供五页 PPT 草稿和主题。'),materialUrl:mark(skillUrl)} },
            { kind:'experience',fields:{title:mark('标题先给结论'),body:mark('把陈述式标题改写为一条可核对的结论。')} },
            { kind:'experience',fields:{title:mark('故意不发布的候选'),body:mark('这一条只用来测试发布范围。')} }
          ][answered++ % 3]]}
        } else if (system.includes('署名心得')) result = {trial:organizedTrial}
        else if (system.includes('只填空着的格子'))
          result = {fields:{summary:mark('AI 建议的用途'),body:mark('模型改写不覆盖提示词原文')}}
        else result = {summary:'素材测试摘要',outline:'素材测试思路',tags:['PPT']}
        return { text: JSON.stringify(result), model: '素材模拟节点' }
      }
    },
    request: async (url, options) => {
      const res = await instance.app.inject({ method: 'POST', url, headers: { ...options.headers,
        authorization: 'Bearer ' + token('测试成员乙') }, payload: options.body })
      return new Response(res.body, { status: res.statusCode })
    }
  })
  let model = await startModel(false)
  try {
    await model.ready()
    const promptDraft = await api('测试成员乙','POST','/materials/drafts',{kind:'prompt',title:'待整理提示词',body:prompt})
    const proposed = await operation('/materials/'+promptDraft.id+'/assist',{version:promptDraft.version},'prompt-assist')
    assert.equal(proposed.fields.summary,'AI 建议的用途')
    assert.equal(proposed.fields.body,undefined)
    assert.equal((await api('测试成员乙','GET','/materials/'+promptDraft.id)).body,prompt)
    const repo = { id:'layout-repo', provider:'测试榜单', title:'项目来源核对', summary:'用测试项目说明验证入口顺序。',
      url:'https://example.org/report', repo:'example/layout-skill' }
    await seedHotItems(instance.pool, [repo], 'github-week')
    const {idea:repoIdea} = await api('测试成员乙', 'POST', '/hotspots/capture', { ref:repo }, 200, 'repo-capture')
    for (let index=0;index<120;index++) {
      const state=await api('测试成员乙','GET','/records/'+repoIdea.id+'/enrichment')
      if (state.status==='done') break
      await pause(100)
    }
    previewed.length=0
    const checked=await operation('/ideas/'+repoIdea.id+'/material-suggestions',{version:repoIdea.version},'repo-suggestions')
    assert.deepEqual(previewed,[skillUrl])
    assert.equal(checked.checkedUrl,skillUrl)
    assert.match(details(tasks('fields').at(-1).user).find(item=>item.id==='E4').text,new RegExp(sourceText))
    await button(owner, 'AI 辅助整理为素材').click()
    await owner.getByLabel('用来帮助分析 · 分析图.png').check()
    await button(owner, '用我的 AI 提议候选').click()
    const skill = owner.getByRole('group', { name: '候选素材 1' })
    const experience = owner.getByRole('group', { name: '候选素材 2' })
    await skill.getByText(/团队已有相同获取入口的素材/).waitFor({ timeout: 40000 })
    await owner.getByText(/当前个人模型不支持读图/).waitFor()
    await owner.getByText(/原文未读取，整理/).waitFor()
    const input = tasks('fields').at(-1)
    assert.ok(input.user.includes('只有测试成员乙能见到的记录'))
    assert.ok(!input.user.includes('测试成员甲的私人笔记'))
    assert.equal(input.images.length, 0)
    for (const [group,kind] of [[skill,'skill'],[experience,'experience']]) {
      await fillMaterialCard(group,kind)
      while (await group.getByRole('button',{name:'确认',exact:true}).count()) {
        await group.getByRole('button',{name:'确认',exact:true}).first().click()
      }
    }
    await experience.getByLabel('可以怎么试').fill('试着从一页开始。')
    await skill.getByLabel('发布这条素材').check()
    await experience.getByLabel('发布这条素材').check()
    await experience.getByText(/选择示例附件/).click()
    await experience.getByLabel('示例图.png', { exact: true }).check()
    await button(owner, '另存成独立图片素材').first().click()
    if (process.env.MATERIAL_TEST_SCREENSHOTS === '1') {
      await experience.scrollIntoViewIfNeeded()
      await memberB.screenshot({ path: 'dist/feature-idea-materials.png', animations: 'disabled' })
    }
    await memberB.setViewportSize({ width: 390, height: 844 })
    const excluded = owner.getByRole('group', { name: '候选素材 3' })
    await excluded.getByLabel('素材名称').fill('此候选标题很长'.repeat(24))
    await excluded.getByLabel('获取链接或来源网址',{exact:true}).fill('https://example.org/' + 'long-segment-'.repeat(50))

    const writes = []
    const pattern = '**/teams/demo/materials/*/publish'
    await memberB.route(pattern, async route => {
      if (route.request().method() !== 'POST') return route.continue()
      const id = decodeURIComponent(new URL(route.request().url()).pathname.split('/').at(-2))
      const title = (await api('测试成员乙','GET','/materials/'+id)).title
      writes.push({ title, key: route.request().headers()['idempotency-key'] })
      if (title === '标题先给结论' && writes.filter(item => item.title === title).length === 1) {
        assert.equal((await route.fetch()).status(), 200)
        return route.abort('failed')
      }
      return route.continue()
    })
    await button(skill,'继续发布，另存为新的用法').click()
    await skill.getByText('已保存 · 中文 PPT 排版 Skill', { exact: true }).waitFor()
    await owner.getByRole('button', { name: /确认发布已选素材.*1/ }).click()
    await owner.getByText(/重试会继续剩余条目/).waitFor()
    await skill.getByText('已保存 · 中文 PPT 排版 Skill', { exact: true }).waitFor()
    await owner.getByRole('button', { name: /确认发布已选素材.*1/ }).click()
    await experience.getByText('已保存 · 标题先给结论', { exact: true }).waitFor()
    await memberB.setViewportSize({ width: 1280, height: 900 })
    await memberB.unroute(pattern)
    assert.equal(writes.length, 3)
    assert.deepEqual(writes[1], writes[2])
    const rows = (await api('测试成员甲', 'GET', '/materials?library=1')).items
    const saved = rows.find(row => row.title === '标题先给结论')
    assert.equal(rows.filter(row => row.data.ideaSource?.id === idea.id).length, 2)
    assert.deepEqual(saved.data.attachments.map(file => file.id), [second.id])
    assert.deepEqual(rows.find(row => row.title === '中文 PPT 排版 Skill').data.attachments, [])
    assert.ok(!JSON.stringify(saved).includes('只有测试成员乙能见到的记录'))
    assert.equal(rows.find(row => row.title === '已有版式 Skill').body, '已有用法，保持原样。')
    memberB.once('dialog', event => event.accept())
    await button(owner, '返回灵感').click()
    await button(owner, '关闭').click()

    await nav(memberA, '素材')
    await memberA.getByLabel('作者').selectOption('测试成员乙')
    await memberA.getByLabel('分类').selectOption('experience')
    await memberA.getByLabel('榜单').selectOption('3')
    await memberA.getByText('标题先给结论', { exact: true }).click()
    assert.ok(await reader.getByLabel('适用场景与具体做法').getAttribute('readonly') !== null)
    await reader.getByRole('link', { name: '示例图.png' }).first().waitFor()
    assert.deepEqual(await api('测试成员甲', 'GET', '/files/' + second.id), png)
    await reader.getByLabel(/留下实际使用心得/).fill(feedbackText)
    await button(reader, '发表心得').click()
    await reader.getByText(feedbackText, { exact: true }).waitFor()
    await Promise.all([
      api('测试成员乙', 'POST', '/materials/' + saved.id + '/feedback', { body: '我按一页复查。', version: saved.version }),
      api('测试成员甲', 'POST', '/materials/' + saved.id + '/feedback', { body: '与第二次试用分开记录。', version: saved.version })
    ])
    assert.equal((await api('测试成员乙', 'GET', '/materials/' + saved.id + '/feedback')).items[0].authorId, '测试成员甲')
    await api('测试成员甲', 'PATCH', '/materials/' + saved.id, { version: saved.version, body: '改别人的正文' }, 403)
    await api('测试成员甲', 'POST', '/materials/' + saved.id + '/organize-feedback', { version: saved.version, feedbackIds: ['x'] }, 403)
    await button(reader, '关闭').click()

    await openBlankCopy(memberA,'测试成员甲使用标题经验的稿件')
    await button(reader, '选用素材').click()
    const picker = reader.getByRole('group', { name: '从素材库选择' })
    await picker.getByRole('checkbox', { name: /标题先给结论/ }).check()
    await button(picker, '加入本次选材').click()
    await button(reader, '保存草稿').click()
    await reader.waitFor({ state: 'hidden' })
    const draft = (await api('测试成员甲', 'GET', '/drafts')).items.find(row => row.title === '测试成员甲使用标题经验的稿件')
    assert.ok(draft)
    await api('测试成员甲', 'PATCH', '/drafts/' + draft.id, { version: draft.version, manualSave: true, body: '修改同一稿件' })
    await api('测试成员甲', 'POST', '/drafts', { title: '第二次使用', data: { materials: [{ id: saved.id, version: saved.version, usage: 'instruction' }] } })
    const ranking = (await api('测试成员乙', 'GET', '/materials?library=1&category=experience&authorId=' + encodeURIComponent('测试成员乙'))).items
    assert.equal(ranking[0].id, saved.id)
    assert.equal(ranking[0].materialUses, 2)
    assert.ok(ranking.some(row => row.materialUses === 0))
    const newest = (await api('测试成员乙', 'GET', '/materials?library=1&sort=time')).items
    assert.deepEqual(newest.map(row => row.createdAt), newest.map(row => row.createdAt).sort().reverse())
    const counts = (await instance.pool.query("SELECT owner_id,count(*)::int AS n FROM desk_activity WHERE metric='materialUses' AND source_id=$1 GROUP BY owner_id", [saved.id])).rows
    assert.deepEqual(counts, [{ owner_id: '测试成员乙', n: 2 }])
    assert.equal((await api('测试成员乙', 'GET', '/materials?library=1&category=file')).items.find(row => row.id === old.id).materialUses, 0)

    await nav(memberB, '素材')
    await memberB.getByLabel('榜单').selectOption('3')
    await memberB.waitForFunction(() => document.querySelectorAll('.tm-library .tm-tile').length === 3)
    await memberB.getByLabel('榜单').selectOption('10')
    await memberB.waitForFunction(() => document.querySelectorAll('.tm-library .tm-tile').length === 10)
    await memberB.getByLabel('榜单').selectOption('')
    await memberB.getByRole('button',{name:new RegExp(saved.title+'.*2 次工作稿引用')}).click()
    const feedback = owner.getByRole('group', { name: '大家的评价' })
    await feedback.locator('article').filter({ hasText: feedbackText }).getByLabel('用于整理试法').check()
    assert.equal(await feedback.locator('article').count(), 3)
    await button(owner, '让 AI 整理').click()
    await owner.getByText('已填入试法，请核对后保存。').waitFor({ timeout: 40000 })
    assert.equal(await owner.getByLabel('可以怎么试').inputValue(), organizedTrial)
    assert.equal((await api('测试成员乙', 'GET', '/materials/' + saved.id)).data.trial, '试着从一页开始。')
    await button(owner, '保存素材').click()
    await owner.waitFor({ state: 'hidden' })
    const version = (await api('测试成员乙', 'GET', '/materials/' + saved.id)).version
    assert.equal(version, saved.version + 1)
    await api('测试成员乙', 'PATCH', '/materials/' + saved.id, { version: saved.version, data: { trial: '错误覆盖' } }, 409)
    const snapshot = await api('测试成员甲', 'GET', '/materials/' + saved.id + '/versions/' + saved.version)
    assert.equal(snapshot.data.trial, '试着从一页开始。')
    assert.equal(draft.data.materials[0].version, snapshot.version)
    assert.equal((await api('测试成员甲', 'GET', '/materials/' + saved.id + '/feedback')).items[0].body, feedbackText)
    const feedbackInput = captured.find(call => call.system.includes('署名心得')).user
    assert.ok(feedbackInput.includes(feedbackText) && !feedbackInput.includes('我按一页复查'))

    await memberA.setViewportSize({ width: 390, height: 844 })
    await memberA.emulateMedia({ colorScheme: 'dark' })
    await nav(memberA, '素材')
    await memberA.getByText(saved.title, { exact: true }).click()
    const widths = await reader.locator('.tm-record-page').evaluate(el => [el.clientWidth, el.scrollWidth])
    assert.ok(widths[1] <= widths[0] + 1, '窄屏页面不应横向溢出')
    if (process.env.MATERIAL_TEST_SCREENSHOTS === '1') {
      await reader.getByRole('group', { name: '大家的评价' }).scrollIntoViewIfNeeded()
      await memberA.screenshot({ path: 'dist/feature-material-feedback-narrow.png', animations: 'disabled' })
    }
    await reader.getByText('素材版本', { exact: true }).click()
    await button(reader, 'v' + saved.version).click()
    await memberA.waitForFunction(value => [...document.querySelectorAll('.tm-record-properties textarea')].some(field => field.value === value), snapshot.data.trial)
    assert.equal(await reader.getByLabel('可以怎么试').inputValue(), snapshot.data.trial)
    await button(reader, '打开来源灵感 · v' + idea.version).click()
    await reader.getByLabel('完整原话').waitFor()
    assert.ok(!(await reader.innerText()).includes('只有测试成员乙能见到的记录'))
    await button(reader, '关闭').click()
    model.stop()
    model = await startModel(true)
    await model.ready()
    await operation('/ideas/' + idea.id + '/material-suggestions', {version:idea.version,imageIds:[first.id]},'vision-check')
    const vision = tasks('fields').at(-1)
    assert.equal(vision.images.length, 1)
    assert.match(vision.images[0].image_url.url, /^data:image\/png;base64,/)
    assert.equal(details(vision.user).find(item=>item.id==='E5').text,'分析图.png')
    const currentIdea = await api('测试成员乙', 'GET', '/ideas/' + idea.id)
    await api('测试成员乙', 'POST', '/ideas/' + idea.id + '/archive', { version: currentIdea.version, archived: true })
    await api('测试成员甲', 'POST', '/ideas/' + idea.id + '/material-suggestions', { version: idea.version }, 404)
    await memberA.getByText(saved.title, { exact: true }).click()
    await button(reader, '打开来源灵感 · v' + idea.version).click()
    await reader.getByText('记录不存在或不可见', { exact: true }).waitFor()
  } finally { model.stop() }
  console.log('素材库双成员：从灵感整理、按附件发布、丢回执重试、找素材、引用和署名、模拟个人 AI 整理均完成。')
}, { materialAi: {
  read:async (_pool,_actor,url)=>{
    previewed.push(url)
    if (url!==skillUrl) return {url,text:'',readBy:''}
    const page = await harvestPreview('https://93.184.216.34/project',async()=>new Response(
      '<html><body><article><p>'+sourceText+'</p></article></body></html>',
      {headers:{'content-type':'text/html'}}))
    return {url,text:page.excerpt,readBy:'server'}
  },
  skill:async()=>({body:'',notices:['请把 SKILL.md 全文贴进 Skill 正文']})
} })
