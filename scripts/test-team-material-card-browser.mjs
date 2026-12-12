import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { fillMaterialCard, withTeamBrowser } from './team-browser-fixture.mjs'
import { writeZip } from '../service/making-zip.ts'
import { startWorkNode } from '../src/work-model-node.js'

const button = (scope,name) => scope.getByRole('button',{name,exact:true})
const templateName = '可编辑验收模板'
const candidateName = '先写可验证的结论'
const pptx = writeZip([{name:'ppt/slideLayouts/slideLayout1.xml',bytes:Buffer.from(
  '<p:sldLayout><p:cSld name="验收封面"><p:ph type="title" idx="1"/></p:cSld></p:sldLayout>')}])

await withTeamBrowser(async ({instance,signIn,nav}) => {
  const auth = person => instance.tokens.find(token=>token.id===person).token
  const prefix = '/v1/teams/demo'
  async function api(person, method, path, payload) {
    const result = await instance.app.inject({method,url:prefix+path,payload,headers:{authorization:'Bearer '+auth(person)}})
    assert.equal(result.statusCode,200,result.body)
    return result.json()
  }
  const reader = await signIn('测试成员乙')
  const page = await signIn('测试成员甲')
  const dialog = page.getByRole('dialog')
  await page.setViewportSize({width:1440,height:1000})
  await nav(page,'素材')
  await page.getByRole('button',{name:/新建素材/}).click()
  await dialog.getByLabel('类型',{exact:true}).selectOption('template')
  await dialog.getByLabel('标题',{exact:true}).fill(templateName)
  await dialog.locator('input[type=file]').setInputFiles({name:'editable.pptx',mimeType:'application/octet-stream',buffer:pptx})
  await dialog.getByRole('link',{name:'editable.pptx'}).first().waitFor()
  await fillMaterialCard(dialog,'template',{skip:['structure']})

  const captured=[]
  const member=await startWorkNode({
    teamId:'demo',userId:'测试成员甲',workspaceId:'w',sessionId:'s',active:()=>true,
    runtime:{
      identity:async()=> '测试成员甲',validSession:()=>true,generation:()=>1,
      capabilities:async()=>({text:true,maxOutput:8000,model:'素材卡 Edge 节点'}),
      async run(task) {
        const {system,user} = task.payload.prompts
        captured.push({system,user})
        const fill=(value,evidence='E1')=>({value,evidence,status:'ai'})
        const result=system.includes('只填空着的格子') ? {fields:{
          'fields.structure':fill('封面使用一个标题占位符。','E2'),
          'fields.replaceSlots':fill('不要覆盖成员填好的替换位置。','E2')
        }} : system.includes('{candidates:[{kind,evidence}]}') ? {candidates:[{kind:'experience',evidence:'E1'}]} :
          system.includes('kinds 阶段') ? {candidates:[{kind:'experience',fields:{
            title:fill(candidateName),body:fill('每页先写能核对的一句话结论。'),summary:fill('帮助快速核对页面重点。'),
            formats:fill(['slides'],'E7'),scenes:fill(['汇报总结'],'E8'),defaultUsage:fill('instruction','E7'),
            'fields.why':fill('先读结论便能决定是否深入看证据。')
          }}]} : {summary:'按脚本整理的灵感',outline:'定位主题\n核对资料\n写出结论',tags:['封面']}
        return {text:JSON.stringify(result)}
      }
    },
    request:(url,opts)=>instance.app.inject({method:opts.method,url,payload:opts.body,
      headers:{...opts.headers,authorization:'Bearer '+auth('测试成员甲')}}).then(res=>new Response(res.body,{status:res.statusCode}))
  })
  const screenshotDir=process.env.TEAM_SCREENSHOT_DIR
  async function shot(name) {
    if (!screenshotDir) return
    await mkdir(screenshotDir,{recursive:true})
    await page.screenshot({path:join(screenshotDir,name+'.png'),animations:'disabled',fullPage:true})
  }
  try {
    await member.ready()
    await button(dialog,'AI 帮我填').click()
    await dialog.getByText('AI 草拟·待确认',{exact:true}).waitFor({timeout:30000})
    assert.equal(await dialog.getByLabel('结构说明',{exact:true}).inputValue(),'封面使用一个标题占位符。')
    assert.equal(await dialog.getByLabel('必须替换的位置',{exact:true}).inputValue(),'替换品牌名称和示例。')
    const stored=(await api('测试成员甲','GET','/materials')).items.find(row=>row.title===templateName)
    assert.equal(stored.state,'draft')
    await nav(reader,'素材')
    assert.equal(await reader.getByText(templateName,{exact:true}).count(),0)
    assert.match(captured.find(call=>call.system.includes('只填空着的格子')).user,/验收封面/)
    await dialog.getByLabel('标题',{exact:true}).scrollIntoViewIfNeeded()
    await shot('12-模板上传和辅助填写')
    await button(dialog,'发布').click()
    await dialog.getByRole('alert').getByText('请先确认 AI 草拟的格子').waitFor()
    await button(dialog,'确认').click()
    await button(dialog,'发布').click()
    await dialog.waitFor({state:'hidden'})
    const published=(await api('测试成员乙','GET','/materials')).items.find(row=>row.title===templateName)
    assert.equal(published.state,'published')
    assert.equal(published.data.card.fields.linkOnly,false)
    assert.deepEqual(published.data.card.pending,[])
    assert.equal(published.data.attachments[0].id,stored.data.attachments[0].id)
    await nav(reader,'灵感')
    const loaded = reader.waitForResponse(async response => {
      const url=new URL(response.url())
      if (!url.pathname.endsWith('/materials') || !response.ok()) return false
      const result=await response.json()
      return result.items?.some(row=>row.id===published.id)
    })
    await nav(reader,'素材')
    await loaded
    await reader.getByRole('button',{name:/可编辑验收模板/}).waitFor()

    const idea=await api('测试成员甲','POST','/ideas',{title:'汇报结论灵感',body:'每页标题要有证据，只写一条结论。'})
    for (let count=0;count<80;count++) {
      const latest=await api('测试成员甲','GET','/records/'+idea.id+'/enrichment')
      if (latest.status==='done') break
      await pause(200)
    }
    await nav(page,'灵感')
    await button(page,'切到规则排').click()
    await page.getByText(idea.title,{exact:true}).first().click()
    await button(dialog,'AI 辅助整理为素材').click()
    await button(dialog,'用我的 AI 提议候选').click()
    const candidate=dialog.getByRole('group',{name:'候选素材 1',exact:true})
    await candidate.getByLabel('素材名称').waitFor({timeout:30000})
    assert.equal(await candidate.getByLabel('素材名称').inputValue(),candidateName)
    assert.equal((await api('测试成员乙','GET','/materials')).items.some(row=>row.title===candidateName),false)
    await button(dialog,'返回灵感').click()
    await button(dialog,'AI 辅助整理为素材').click()
    await candidate.getByLabel('素材名称').waitFor()
    assert.equal(await candidate.getByLabel('素材名称').inputValue(),candidateName)
    await shot('13-灵感候选确认和发布')
    while (await candidate.getByRole('button',{name:'确认',exact:true}).count())
      await candidate.getByRole('button',{name:'确认',exact:true}).first().click()
    await candidate.getByLabel('发布这条素材').check()
    await dialog.getByRole('button',{name:/确认发布已选素材/}).click()
    await candidate.getByText('已保存 · '+candidateName,{exact:true}).waitFor()
    const candidateRecord=(await api('测试成员乙','GET','/materials')).items.find(row=>row.title===candidateName)
    assert.equal(candidateRecord.state,'published')
    assert.equal(candidateRecord.data.ideaSource.id,idea.id)
    const { rows:[fact] }=await instance.pool.query('SELECT run_id,published_at FROM desk_candidate_facts WHERE draft_id=$1',[candidateRecord.id])
    assert.equal(fact.run_id,candidateRecord.data.card.aiRunId)
    assert.ok(fact.published_at)

    // 下架与重新上架：作者在详情里下架，素材库默认不再显示，「显示 → 已下架」里能找回并重新上架。
    await button(dialog,'返回灵感').click()
    await button(dialog,'关闭').click()
    await dialog.waitFor({state:'hidden'})
    await nav(page,'素材')
    const row=()=>page.getByRole('button',{name:new RegExp(candidateName)}).first()
    await row().click()
    page.once('dialog',prompt=>prompt.accept())
    await button(dialog,'下架素材').click()
    await dialog.waitFor({state:'hidden'})
    assert.ok((await api('测试成员甲','GET','/materials/'+candidateRecord.id)).archivedAt)
    await row().waitFor({state:'detached'})
    await page.getByLabel('显示',{exact:true}).selectOption('aside')
    await row().click()
    await shot('14-已下架素材')
    await button(dialog,'重新上架').click()
    await dialog.waitFor({state:'hidden'})
    assert.equal((await api('测试成员甲','GET','/materials/'+candidateRecord.id)).archivedAt,undefined)
    console.log('素材卡 Edge：PPTX 辅助填写与确认、候选重开、私有草稿、发布、事实入库及下架与重新上架通过。')
  } finally { member.stop() }
}, {pollHotspots:false})
