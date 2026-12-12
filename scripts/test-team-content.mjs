import assert from 'node:assert/strict'
import { setTimeout as pause } from 'node:timers/promises'
import { fillMaterialCard, withTeamBrowser } from './team-browser-fixture.mjs'
import { startWorkNode } from '../src/work-model-node.js'
import { copyPlan } from './team-making-fixture.mjs'
import { harvestPreview } from '../src/harvest.js'
import { readHotspots } from '../service/jobs-feed.ts'
import { hotspotBoards } from '../service/hotspot-boards.ts'

const topic = 'Studio previews ink model'
const summary = '工作室预告墨迹模型，将开放草图预览。'
const reference = 'https://93.184.216.34/preview'
const picture = 'https://images.example.test/cover.png'
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jmZ0AAAAASUVORK5CYII=', 'base64')
const button = (root,name) => root.getByRole('button',{name,exact:true})
const tile = (root,title) => root.locator('.tm-tile').filter({has:root.getByText(title,{exact:true})})
const dialog = page => page.getByRole('dialog')
const panel = page => page.locator('.tm-sheet').last()

async function waitUntil(check,description) {
  const end = Date.now()+30000
  while(Date.now()<end) {
    if(await check()) return
    await pause(100)
  }
  assert.fail(description)
}

async function memberNode(instance,member,inputs) {
  const token=instance.tokens.find(t=>t.id===member).token
  const node=await startWorkNode({
    userId:member,teamId:'demo',sessionId:'s',workspaceId:'w',active:()=>true,
    runtime:{
      identity:async()=>member,generation:()=>1,validSession:(s,w)=>s==='s'&&w==='w',
      capabilities:async()=>({text:true,image:false,vision:false,maxOutput:8000,model:member+'测试节点'}),
      async run(task) {
        const {system,user}=task.payload.prompts
        inputs.push({member,system,user})
        let output
        if(system.includes('{sentence}')) output={sentence:summary}
        else if(system.endsWith('{title,description,excerpt}')) output={title:'墨迹模型预告',description:'即将开放草图预览。',excerpt:'官方测试仍在进行。'}
        else if(system.includes('3 至 5 条思路')) output={summary:'墨迹预告',outline:'素材依据\n测试条件\n可尝试的做法',tags:['墨迹','教程']}
        else if(system.includes('{format,alternatives[],known:')) output={format:'copy',alternatives:[],known:{audience:{value:'墨迹学习者',evidence:'E1'}},missing:[]}
        else if(system.includes('{title,coverText,outline[]')) output=copyPlan({title:'墨迹教程成稿'})
        else if(system.includes('{text:"纯文本正文"}')) output={text:member+'的工作稿正文'}
        else if(system.includes('创作者原文提炼')) output={name:'先给结论',summary:'先交代结果，再解释做法。',
          opening:'从结论开场',samples:['先给你看结果，再带你做一遍。','捏造的样句。']}
        else output=member+'的工作稿正文'
        return {text:typeof output==='string'?output:JSON.stringify(output),model:member+'测试节点'}
      }
    },
    request:async(url,options)=>{
      const r=await instance.app.inject({method:'POST',url,headers:{...options.headers,authorization:'Bearer '+token},payload:options.body})
      return new Response(r.body,{status:r.statusCode})
    }
  })
  await node.ready()
  return node
}

async function useSources(context) {
  // Isolate the external page transport. Use the application's real HTML extractor for the preview.
  await context.route('**/source-preview',async route=>{
    const url=route.request().postDataJSON().url
    if(url!==reference)return route.fulfill({status:422,json:{error:'来源暂不可用'}})
    const html='<html><head><title>'+topic+'</title><meta name="description" content="Preview available soon"><meta property="og:image" content="'+picture+'"></head><body><article><p>Official tests are still underway.</p></article></body></html>'
    const data=await harvestPreview(url,async()=>new Response(html,{headers:{'content-type':'text/html'}}))
    await route.fulfill({json:data})
  })
  await context.route(picture,route=>route.fulfill({contentType:'image/png',body:png}))
  await context.route('**/bad.png',route=>route.fulfill({status:404,body:''}))
}

async function group(page,dimension,title){
  await page.getByLabel('分组',{exact:true}).selectOption(dimension)
  await tile(page,title).click()
}

async function checkTeamFollows({ admin, member, nav, pool }) {
  await nav(admin,'热点')
  await admin.getByRole('searchbox',{name:'搜索已收录热点'}).fill('Studio')
  await button(admin,'搜索').click()
  await button(admin,topic).waitFor()
  await button(admin,'持续关注这个主题').click()
  await waitUntil(async () => (await pool.query('SELECT count(*)::int AS n FROM desk_hot_follows')).rows[0].n===1, '保存团队主题')
  await nav(member,'热点')
  await member.getByText('团队关注',{exact:true}).click()
  await button(member,'Studio').click()
  await button(member,topic).waitFor()
  assert.equal(await member.getByRole('searchbox',{name:'搜索已收录热点'}).inputValue(),'Studio')
  assert.equal(await button(member,'持续关注这个主题').count(),0)
  await nav(admin,'设置')
  await admin.getByText('团队长期关注',{exact:true}).click()
  await button(admin,'Studio').click()
  await button(admin,topic).waitFor()
  assert.equal(await admin.getByRole('searchbox',{name:'搜索已收录热点'}).inputValue(),'Studio')
  await nav(admin,'设置')
  await admin.getByText('团队长期关注',{exact:true}).click()
  await button(admin,'取消关注 Studio').click()
  await button(admin,'Studio').waitFor({state:'hidden'})
  const sample = '测试仓库的新版本'
  await readHotspots(pool,'github:demo/studio',true,async () => Response.json([
    {id:78,name:sample,html_url:'https://github.com/demo/studio/releases/tag/v1',published_at:'2026-11-01T10:00:00Z'}
  ]))
  await admin.getByLabel('GitHub 仓库的新版本').fill('demo/studio')
  await button(admin,'保存关注来源').click()
  await button(admin,'查看关注动态').waitFor()
  await nav(member,'设置')
  await member.getByLabel('外观').waitFor()
  assert.equal(await member.getByLabel('工作台语言').count(),0)
  assert.equal(await member.getByText('团队长期关注',{exact:true}).count(),0)
  await nav(member,'热点')
  await member.getByText('团队关注',{exact:true}).click()
  await button(member,'查看关注动态').click()
  await member.getByText('团队关注动态',{exact:true}).first().waitFor()
  await button(member,sample).waitFor()
}

async function learnFromSentPost({pool, page, nav, inputs}) {
  await nav(page,'成品')
  await page.getByLabel('发布情况').waitFor()
  const artifact = (await pool.query("SELECT id,version FROM desk_records WHERE kind='artifact' AND author_id='测试成员乙'")).rows[0]
  const sentText = '这是发布前改过的最终文字。先给你看结果，再带你做一遍。'
  await pool.query("INSERT INTO desk_connections(id,team_id,owner_id,platform,label,target_id,secret) VALUES('style-channel','demo','测试成员乙','telegram','写作样本频道','-1001','fixture')")
  await pool.query(`INSERT INTO desk_deliveries(id,team_id,owner_id,artifact_id,artifact_version,connection_id,body,request_id,scheduled_at,status,actual_at,confirmed_at,receipt)
    VALUES('style-post','demo','测试成员乙',$1,$2,'style-channel',$3,'style-post',now(),'sent',now(),now(),'{"ids":[7]}'::jsonb)`,
    [artifact.id,artifact.version,sentText])
  const savedCards = async () => (await pool.query("SELECT * FROM desk_records WHERE kind='style' AND author_id='测试成员乙' AND title='先给结论'")).rows
  const modelCalls = () => inputs.filter(x => x.system.includes('创作者原文提炼'))
  await nav(page,'帖子')
  await button(page,'从这篇作品学习写法').click()
  const sheet = dialog(page)
  await sheet.getByText(sentText,{exact:true}).waitFor()
  assert.equal(modelCalls().length,0)
  await button(sheet,'用我的 AI 提炼').click()
  await sheet.getByRole('heading',{name:'先给结论'}).waitFor({timeout:30000})
  assert.equal((await savedCards()).length,0)
  assert.equal(modelCalls().length,1)
  assert.equal(JSON.parse(modelCalls()[0].user.split('\n参数：')[0].slice('资料：'.length))[0].text,sentText)
  await button(sheet,'保存为团队风格卡').click()
  await sheet.waitFor({state:'hidden'})
  const published = await savedCards()
  assert.equal(published.length,1)
  assert.deepEqual(published[0].data.samples,['先给你看结果，再带你做一遍。'])
  await nav(page,'风格')
  await page.getByText('先给结论',{exact:true}).first().click()
  await button(dialog(page),'用这个写').click()
  await page.locator('summary').filter({hasText:'我的写作'}).click()
  await page.getByText(/至少两篇不同的 AI 初稿/).waitFor()
  await page.locator('summary').filter({hasText:/^更多$/}).click()
  const [download]=await Promise.all([
    page.waitForEvent('download'),
    button(page,'下载我的写作说明（SKILL.md）').click()
  ])
  assert.equal(download.suggestedFilename(),'SKILL.md')
  const bytes=[]
  for await(const chunk of await download.createReadStream()) bytes.push(chunk)
  assert.match(Buffer.concat(bytes).toString('utf8'),/先交代结果，再解释做法/)
  assert.equal(modelCalls().length,1)
}
async function drag(page,card,dx,dy){
  // The scatter view pans its own camera; browser scrolling cannot reveal an offscreen card.
  const stage=await page.locator('.md-stage').boundingBox()
  const before=await card.boundingBox()
  const center={x:stage.x+stage.width/2,y:stage.y+stage.height/2}
  const offstage=before.x<stage.x+10 || before.x+before.width>stage.x+stage.width-10 ||
    before.y<stage.y+70 || before.y+before.height>stage.y+stage.height-76
  if(offstage) {
    await page.mouse.move(center.x, center.y)
    await page.mouse.wheel(before.x+before.width/2-center.x, before.y+before.height/2-center.y)
    await waitUntil(async()=>{
      const placed=await card.boundingBox()
      return Math.abs(placed.x+placed.width/2-center.x)<4 && Math.abs(placed.y+placed.height/2-center.y)<4
    },'平移镜头显示保存位置的灵感卡')
  }
  const box=await card.boundingBox()
  const x=box.x+35,y=box.y+25
  await page.mouse.move(x,y)
  await page.mouse.down()
  await page.mouse.move(x+dx,y+dy,{steps:6})
  await page.mouse.up()
}

await withTeamBrowser(async({instance,signIn,nav})=>{
  const {pool}=instance
  const inputs=[]
  const entries=[
    {id:1,title:topic,summary:'Preview available soon',image:picture,publishedAt:'2026-11-01T09:00:00Z',links:{original:reference}},
    {id:2,title:'Title only',image:'https://images.example.test/bad.png',links:{original:'https://example.test/missing'}}
  ]
  const fixture = hotspotBoards(pool, { fetchBoard: async () => ({
    asOf: new Date().toISOString(), items: entries.map(item => ({
      id: String(item.id), provider: 'AIHOT', source: 'AIHOT', title: item.title, image: item.image,
      summary: item.summary || '', url: item.links.original, publishedAt: item.publishedAt || null
    }))
  }) })
  await pool.query("UPDATE desk_hot_boards SET next_fetch=now()+interval '1 day' WHERE board_key<>'aihot-news'")
  try { await fixture.refresh(['aihot-news']) } finally { await fixture.close() }
  const memberA=await signIn('测试成员甲'),memberB=await signIn('测试成员乙')
  for(const page of [memberA,memberB]){page.setDefaultTimeout(12000);await useSources(page.context())}
  const nodes=[]
  try {
    nodes.push(await memberNode(instance,'测试成员甲',inputs),await memberNode(instance,'测试成员乙',inputs))
    const admin = await signIn('管理员')
    await checkTeamFollows({admin, member:memberA, nav, pool})
    await admin.context().close()
    await nav(memberA,'热点')
    await button(memberA,'AIHOT').click()
    await button(memberA,'近期资讯').click()
    const card=memberA.locator('article').filter({has:button(memberA,topic)})
    await card.getByRole('button',{name:'用我的 AI 提炼一句话'}).click()
    await card.getByText(summary,{exact:true}).waitFor({timeout:30000})
    assert.equal(await card.locator('img').evaluate(el=>el.complete && el.naturalWidth>0),true)
    const opened=memberA.waitForEvent('popup')
    await card.locator('a').filter({has:memberA.locator('img')}).click()
    const photo=await opened
    await photo.waitForLoadState()
    assert.equal(photo.url(),picture)
    await photo.close()
    await button(memberA,topic).click()
    await panel(memberA).getByText(/Official tests are still underway/).waitFor()
    await button(panel(memberA),'中文翻译').click()
    await panel(memberA).getByText('墨迹模型预告',{exact:true}).waitFor({timeout:30000})
    await button(panel(memberA),'原文').click()
    await panel(memberA).getByText(/Official tests are still underway/).waitFor()
    await panel(memberA).getByText('我的私人笔记',{exact:true}).click()
    await memberA.getByLabel('我的私人笔记').fill('仅测试成员甲可见')
    await button(memberA,'仅自己保存').click()
    await memberA.getByText('已保存',{exact:true}).waitFor()
    await button(panel(memberA),'加入我的灵感').click()
    await dialog(memberA).waitFor()
    await button(dialog(memberA),'关闭').click()
    const idea=async()=> (await pool.query("SELECT * FROM desk_records WHERE kind='idea' AND author_id='测试成员甲' AND title=$1",[topic])).rows[0]
    await waitUntil(async()=> (await idea())?.tags?.includes('墨迹'),'新热点入库并完成本人节点标签')
    const original=await idea()
    assert.equal(original.data.source.translation.title,'墨迹模型预告')
    assert.equal(original.data.source.image,picture)
    assert.equal(original.data.source.publishedAt,'2026-11-01T09:00:00.000Z')
    assert.equal(original.data.source.originalTitle,topic)
    assert.ok(original.body.includes('Official tests'))
    const pos=async(id)=>(await pool.query('SELECT x,y,version FROM desk_positions WHERE idea_id=$1',[id])).rows[0]
    const initial=await pos(original.id)
    await memberA.getByRole('searchbox',{name:'搜索已收录热点'}).fill('Title only')
    await button(memberA,'搜索').click()
    await button(memberA,'Title only').click()
    await panel(memberA).getByText(/来源页暂时打不开/).waitFor()
    await panel(memberA).getByText('目前只取得标题。').waitFor()
    await button(panel(memberA),'关闭').click()
    await button(memberA,'返回榜单').click()
    await button(memberA,topic).waitFor()
    await nav(memberB,'热点')
    await button(memberB,'AIHOT').click()
    await button(memberB,'近期资讯').click()
    await button(memberB,topic).click()
    await panel(memberB).getByText('我的私人笔记',{exact:true}).click()
    await waitUntil(async()=> !(await memberB.getByLabel('我的私人笔记').isDisabled()),'私人笔记加载')
    assert.equal(await memberB.getByLabel('我的私人笔记').inputValue(),'')
    await button(panel(memberB),'关闭').click()

    await nav(memberA,'灵感')
    await memberA.locator('.md-stage').waitFor()
    assert.equal(await memberA.getByLabel('灵感板').inputValue(),'测试成员甲')
    await memberA.getByLabel('灵感板').selectOption('')
    assert.equal(await button(memberA,'切到画布').count(),0)
    await memberA.getByLabel('灵感板').selectOption('测试成员甲')
    await button(memberA,'切到画布').click()
    const ownCard=memberA.locator('.tm-card').filter({hasText:topic})
    await drag(memberA,ownCard,75,40)
    await waitUntil(async()=> (await pos(original.id)).version>initial.version,'保存本人画布位置')
    const placed=await pos(original.id)
    await button(memberA,'放大').click()
    await button(memberA,'缩小').click()
    await memberA.getByLabel('相关灵感').fill('Studio')
    await button(memberA,'放回去').click()
    await button(memberA,'回到起点').click()
    assert.deepEqual(await pos(original.id),placed)

    await nav(memberA,'热点')
    await button(memberA,'AIHOT').click()
    await button(memberA,'近期资讯').click()
    const cacheRoute='**/hotspots/chinese/cache', createRoute='**/teams/demo/ideas', captureRoute='**/hotspots/capture'
    let cacheUnavailable=0
    const attempts=[]
    await memberA.route(cacheRoute,async route=>{
      if(route.request().postDataJSON().items[0]?.id==='detail') {
        cacheUnavailable++
        return route.fulfill({status:503,json:{error:'测试缓存暂停'}})
      }
      return route.continue()
    })
    await memberA.route(captureRoute,async route=>{
      if(route.request().method()!=='POST')return route.continue()
      attempts.push({body:route.request().postData(),key:route.request().headers()['idempotency-key']})
      if(attempts.length===1) {
        const response=await route.fetch()
        assert.equal(response.status(),200)
        return route.abort('failed')
      }
      return route.continue()
    })
    const capture=memberA.locator('article').filter({has:button(memberA,'Title only')}).getByRole('button',{name:'加入我的灵感'})
    await capture.click()
    await memberA.getByRole('alert').waitFor()
    await memberA.unroute(cacheRoute)
    await capture.click()
    await dialog(memberA).waitFor()
    assert.equal(cacheUnavailable,0,'收进灵感不再从浏览器拼装证据')
    assert.equal(attempts.length,2)
    assert.deepEqual(attempts[0],attempts[1])
    assert.deepEqual(Object.keys(JSON.parse(attempts[0].body)),['ref'])
    assert.equal((await pool.query("SELECT id FROM desk_records WHERE author_id='测试成员甲' AND title='Title only'")).rowCount,1)
    await memberA.unroute(captureRoute)
    await button(dialog(memberA),'关闭').click()
    await nav(memberA,'灵感')
    assert.equal(await memberA.getByLabel('灵感板').inputValue(),'测试成员甲')
    await memberA.locator('.tm-card').filter({hasText:'Title only'}).waitFor()
    assert.deepEqual(await pos(original.id),placed)
    await nav(memberB,'灵感')
    await memberB.getByLabel('灵感板').selectOption('')
    await memberB.getByLabel('灵感板').selectOption('测试成员甲')
    await button(memberB,'切到画布').click()
    const colleague=memberB.locator('.tm-card').filter({hasText:topic})
    await drag(memberB,colleague,55,45)
    assert.deepEqual(await pos(original.id),placed)
    // Verify the read-only drag above, then use the stable wall to open the exact card for copying.
    if(await dialog(memberB).isVisible())await button(dialog(memberB),'关闭').click()
    await button(memberB,'切到规则排').click()
    await tile(memberB,topic).click()
    await button(dialog(memberB),'加入我的灵感').click()
    await waitUntil(async()=>Boolean((await pool.query("SELECT id FROM desk_records WHERE kind='idea' AND author_id='测试成员乙'")).rowCount),'同事副本归测试成员乙')
    await button(dialog(memberB),'关闭').click()

    // Control only the historical clock, to exercise day grouping, time range and sorting deterministically.
    await pool.query("UPDATE desk_records SET first_published_at='2026-11-18T02:00Z',modified_at='2026-11-25T04:00Z' WHERE id=$1",[original.id])
    await pool.query("UPDATE desk_records SET first_published_at='2026-10-31T15:59Z' WHERE kind='idea' AND title='Title only'")
    await nav(memberA,'素材')
    assert.equal(await button(memberA,'切到画布').count(),0)
    await memberA.getByRole('button',{name:/新建素材/}).click()
    await dialog(memberA).getByLabel('标题',{exact:true}).fill('墨迹用稿规范')
    await dialog(memberA).getByLabel('类型',{exact:true}).selectOption('skill')
    await dialog(memberA).getByLabel('Skill 用途与基本用法',{exact:true}).fill('墨迹一律从左向右写。')
    await dialog(memberA).getByLabel('获取链接或来源网址',{exact:true}).fill(reference)
    await fillMaterialCard(dialog(memberA),'skill',{card:{formats:['copy'],fields:{
      callable:'work',skillBody:'---\nname: ink-draft\ndescription: 墨迹写作\n---\n墨迹一律从左向右写。'
    }}})
    await button(dialog(memberA),'发布').click()
    await group(memberA,'kind','Skill')
    await tile(memberA,'墨迹用稿规范').waitFor()
    await nav(memberA,'灵感')
    await memberA.getByLabel('灵感板').selectOption('')
    for(const dimensions of [[['tag','墨迹'],['author','测试成员甲']],[['author','测试成员甲'],['tag','教程']]]){
      for(const [dimension,title] of dimensions) await group(memberA,dimension,title)
      await group(memberA,'day','2026-11-18')
      await tile(memberA,topic).waitFor()
      await button(memberA,'返回上一级').click()
      await button(memberA,'全部').click()
    }
    await memberA.getByLabel('灵感板').selectOption('测试成员甲')
    await memberA.getByLabel('起始日',{exact:true}).fill('2026-10-31')
    await memberA.getByLabel('结束日',{exact:true}).fill('2026-11-18')
    await memberA.getByLabel('时间顺序').selectOption({label:'从旧到新'})
    await waitUntil(async()=> (await memberA.locator('.tm-tile strong').allTextContents()).join('|')==='Title only|'+topic,'含首尾的升序')
    await memberA.getByLabel('时间顺序').selectOption({label:'从新到旧'})
    await waitUntil(async()=> (await memberA.locator('.tm-tile strong').allTextContents()).join('|')===topic+'|Title only','降序')
    await memberA.getByLabel('结束日',{exact:true}).fill('')
    await memberA.getByLabel('日期依据').selectOption('modified')
    await memberA.getByLabel('起始日',{exact:true}).fill('2026-11-25')
    await button(memberA,'仅起始日').click()
    await tile(memberA,topic).getByText(/最近修改.*2026-11-25/).waitFor()
    await memberA.getByLabel('起始日',{exact:true}).fill('2026-11-26')
    await button(memberA,'仅起始日').click()
    await memberA.getByText(/没有符合条件的灵感/).waitFor()

    await memberB.getByLabel('灵感板').selectOption('测试成员乙')
    await button(memberB,'切到画布').click()
    const copy=memberB.locator('.tm-card').filter({hasText:topic})
    await drag(memberB,copy,-35,15)
    await copy.click()
    await button(dialog(memberB),'开始创作').click()
    const studio=memberB.getByRole('dialog',{name:'一键创作',exact:true})
    await studio.getByLabel('创作需求').fill('向墨迹学习者介绍墨迹排版')
    await button(studio,'分析创作需求').click()
    await studio.getByRole('group',{name:'需求卡'}).waitFor()
    assert.equal(await studio.getByLabel('受众',{exact:true}).inputValue(),'墨迹学习者')
    await button(studio,'确认需求并开始').click()
    await button(studio,'查看全部素材').click()
    await studio.getByRole('checkbox',{name:/墨迹用稿规范/}).check()
    await button(studio,'保存选材').click()
    await button(studio,'用 AI 准备方案').click()
    await studio.getByLabel('方案标题').waitFor()
    await button(studio,'确认方案').click()
    await button(studio,'开始生成').click()
    await button(memberB.getByRole('dialog',{name:'登记帖子链接'}),'稍后登记').click()
    await waitUntil(async()=>await dialog(memberB).getByRole('textbox',{name:'正文',exact:true}).inputValue()==='测试成员乙的工作稿正文','读取正文')
    const archiveRoute='**/makings/*/finalize'
    const archiveAttempts=[]
    await memberB.route(archiveRoute,async route=>{
      archiveAttempts.push({body:route.request().postData(),key:route.request().headers()['idempotency-key']})
      if(archiveAttempts.length===1) {
        const response=await route.fetch()
        assert.equal(response.status(),200)
        return route.abort('failed')
      }
      return route.continue()
    })
    await button(dialog(memberB),'回传成品').click()
    await dialog(memberB).getByRole('alert').waitFor()
    await button(dialog(memberB),'回传成品').click()
    await button(memberB.getByRole('dialog',{name:'填写评价',exact:true}),'稍后填写').click()
    await dialog(memberB).getByRole('heading',{name:'成品',exact:true}).waitFor()
    assert.equal(archiveAttempts.length,2)
    assert.deepEqual(archiveAttempts[0],archiveAttempts[1])
    await memberB.unroute(archiveRoute)
    assert.equal((await pool.query("SELECT id FROM desk_records WHERE kind='artifact' AND author_id='测试成员乙'")).rowCount,1)
    assert.equal(await dialog(memberB).getByLabel('类型',{exact:true}).inputValue(),'article')
    assert.equal(await dialog(memberB).getByLabel('正文',{exact:true}).getAttribute('readonly'),'')
    await dialog(memberB).getByRole('group',{name:'用到的素材版本'}).getByRole('button').click()
    assert.equal(await dialog(memberB).getByLabel('Skill 用途与基本用法',{exact:true}).inputValue(),'墨迹一律从左向右写。')
    await button(dialog(memberB),'关闭').click()
    await nav(memberB,'成品')
    assert.equal(await button(memberB,'切到画布').count(),0)
    await group(memberB,'kind','图文')
    await tile(memberB,'墨迹教程成稿').waitFor()
    assert.ok(inputs.some(r=>r.member==='测试成员乙'&&r.user.includes('墨迹学习者')&&r.user.includes('墨迹一律从左向右写。')))

    await nav(memberB,'灵感')
    const note='Studio 采访提纲。保存完整原话，并在记下来的同时找到之前收录的相关灵感。'
    const captureInput=memberB.getByRole('textbox',{name:'记下灵感'})
    const noteAttempts=[]
    await memberB.route(createRoute,async route=>{
      if(route.request().method()!=='POST')return route.continue()
      noteAttempts.push(route.request().headers()['idempotency-key'])
      if(noteAttempts.length===1){
        assert.equal((await route.fetch()).status(),200)
        return route.abort('failed')
      }
      return route.continue()
    })
    await captureInput.fill(note)
    await captureInput.press('Enter')
    await memberB.getByRole('alert').waitFor()
    assert.equal(await captureInput.inputValue(),note)
    await captureInput.press('Enter')
    await button(memberB,'放回去').waitFor()
    assert.ok(noteAttempts[0])
    assert.deepEqual(noteAttempts,[noteAttempts[0],noteAttempts[0]])
    assert.equal((await pool.query("SELECT id FROM desk_records WHERE kind='idea' AND author_id='测试成员乙' AND body=$1",[note])).rowCount,1)
    await button(memberB,'放回去').click()
    await memberB.unroute(createRoute)
    const quickLink='https://example.test/team-note'
    await captureInput.fill(quickLink)
    await captureInput.press('Enter')
    await waitUntil(async()=>Boolean((await pool.query("SELECT id FROM desk_records WHERE author_id='测试成员乙' AND data->'source'->>'url'=$1",[quickLink])).rowCount),'画布链接经团队接口保存')
    const formLink='https://example.test/interview'
    await button(memberB,'新建灵感').click()
    await dialog(memberB).getByLabel('标题',{exact:true}).fill('带来源的手写灵感')
    await dialog(memberB).getByLabel('完整原话').fill('采访提纲\n\n保留这两段。')
    await dialog(memberB).getByLabel('参考网址').fill(formLink)
    await button(dialog(memberB),'保存灵感').click()
    await dialog(memberB).waitFor({state:'hidden'})
    const {rows:[fromForm]} = await pool.query("SELECT body,data FROM desk_records WHERE author_id='测试成员乙' AND data#>>'{source,url}'=$1",[formLink])
    assert.equal(fromForm.body,'采访提纲\n\n保留这两段。')
    assert.equal(fromForm.data.source.type,'web')

    const drop=await memberB.evaluateHandle(bytes=>{
      const data=new DataTransfer()
      data.items.add(new File([Uint8Array.from(bytes)],'灵感附件.png',{type:'image/png'}))
      return data
    },Array.from(png))
    try { await memberB.locator('.md-stage').dispatchEvent('drop',{dataTransfer:drop}) }
    finally { await drop.dispose() }
    await waitUntil(async()=>Boolean((await pool.query("SELECT id FROM desk_records WHERE author_id='测试成员乙' AND title='灵感附件.png' AND jsonb_array_length(data->'attachments')=1")).rowCount),'画布拖入附件归属本人')
    await learnFromSentPost({pool,page:memberB,nav,inputs})
    console.log('通过：双成员 Edge 完成热点中英文与配图、私人笔记、收藏及丢回执重试、双序分类、时间区间与排序、个人画布与副本、选用同事 Skill 成稿、成品归档与素材版本回查、画布快捷录入及附件。')
  } catch (error) {
    console.error('内容链路中断', error.message, '个人节点调用', inputs.map(input=>input.system.slice(0,16)))
    throw error
  } finally { for(const node of nodes)node.stop() }
}, { hotCapture: { readSource: async (_pool, _actor, url) => url === reference
  ? { text:'Official tests are still underway.', description:'Preview available soon', readBy:'server' }
  : { text:'', readBy:'' } } })
