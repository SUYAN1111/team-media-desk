import assert from 'node:assert/strict'
import { mkdir, readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { readZipEntries } from '../service/zip-read.ts'
import { withTeamBrowser } from './team-browser-fixture.mjs'
import { fakeMakingNode, makingApi, waitFor } from './team-making-fixture.mjs'

const button=(scope,name)=>scope.getByRole('button',{name,exact:true})
const studio=page=>page.getByRole('dialog',{name:'一键创作',exact:true})
const editor=page=>page.getByRole('dialog',{name:'工作稿详情',exact:true})
const output=process.env.TEAM_CREATION_SCREENSHOTS
const screenshot=async(page,name)=>{ if (output) {
  await mkdir(output,{recursive:true})
  await page.screenshot({path:resolve(output,name+'.png'),animations:'disabled'})
}}

await withTeamBrowser(async({instance,nav,signIn})=>{
  const calls=[]
  const node=await fakeMakingNode(instance,'测试成员甲',{calls})
  const author=makingApi(instance,'测试成员甲')
  const page=await signIn('测试成员甲')
  page.setDefaultTimeout(15000)
  await page.setViewportSize({width:1440,height:1000})
  try {
    await nav(page,'一键创作')
    const list=page.locator('.tm-library')
    await button(list,'空白开始').click()
    await button(studio(page),'关闭').click()
    assert.deepEqual((await author.call('GET','/makings/mine')).items,[])
    await button(list,'AI 帮我做').click()
    const form=studio(page)
    await screenshot(page,'01-工作室-需求')
    await form.getByLabel('成品名称').fill('AI 访谈简稿')
    await form.getByLabel('创作需求').fill('给团队写一篇有事实出处的访谈简稿')
    await button(form,'分析创作需求').click()
    await form.getByRole('group',{name:'需求卡'}).waitFor()
    assert.equal(await form.getByLabel('创作类型').inputValue(),'copy')
    await button(form,'确认需求并开始').click()
    await button(form,'推荐素材').click()
    await form.getByText('这次没有推荐，可以手工选材。').waitFor()
    await button(form,'保存选材').click()
    await button(form,'用 AI 准备方案').click()
    await form.getByLabel('方案标题').waitFor()
    await form.getByLabel('方案标题').fill('团队访谈成稿')
    await screenshot(page,'02-工作室-方案')
    await button(form,'确认方案').click()
    await button(form,'开始生成').click()
    await editor(page).getByText('来自一键创作 · AI 访谈简稿').waitFor({timeout:35000})
    const record=editor(page)
    const info=await waitFor(async()=>{
      const value=(await author.call('GET','/makings/mine')).items.find(item=>item.title==='AI 访谈简稿')
      return value?.stage==='editing' && value
    },'编辑中的创作')
    const flowPath='/makings/'+info.id
    assert.equal((await author.call('GET',flowPath)).linkPrompt,'pending')
    await button(page.getByRole('dialog',{name:'登记帖子链接'}),'稍后登记').click()
    await record.getByText('检查',{exact:true}).waitFor()
    assert.equal(await record.getByLabel('正文',{exact:true}).inputValue(),'替身模型写出的正文')
    await screenshot(page,'03-编辑器-AI')
    await record.getByLabel('正文',{exact:true}).fill('核对后由成员修改的正文。')
    const [download]=await Promise.all([page.waitForEvent('download'),button(record,'导出为接管包').click()])
    const files=readZipEntries(await readFile(await download.path()),()=>true)
    assert.match(files.get('03-制作方案.md').toString(),/核对后由成员修改的正文。/)
    assert.equal((await author.call('GET',flowPath)).stage,'editing')
    await button(record,'回传成品').click()
    const aiReview=page.getByRole('dialog',{name:'填写评价',exact:true})
    await aiReview.getByLabel('推荐合适吗').waitFor()
    await button(aiReview,'稍后填写').click()
    const artifact=page.getByRole('dialog',{name:'成品详情',exact:true})
    await artifact.getByText('已有最终作品',{exact:true}).first().waitFor()
    assert.equal(await artifact.getByLabel('正文',{exact:true}).inputValue(),'核对后由成员修改的正文。')
    assert.equal((await author.call('GET',flowPath)).stage,'done')
    await button(artifact,'关闭').click()
    await list.getByText('还没有进行中的创作').waitFor()

    const aiBefore=calls.length
    await button(list,'空白开始').click()
    await form.getByLabel('成品名称').fill('空白访谈稿')
    await form.getByLabel('创作需求').fill('本人撰写一段采访稿')
    await form.getByLabel('创作类型').selectOption('copy')
    await button(form,'开始').click()
    assert.equal(await button(form,'推荐素材').count(),0)
    await button(form,'保存选材').click()
    await record.getByLabel('正文',{exact:true}).fill('完全由本人撰写。')
    await screenshot(page,'04-编辑器-空白')
    await button(record,'回传成品').click()
    await button(page.getByRole('dialog',{name:'登记帖子链接'}),'稍后登记').click()
    await button(page.getByRole('dialog',{name:'填写评价',exact:true}),'稍后填写').click()
    await artifact.getByText('已有最终作品',{exact:true}).first().waitFor()
    assert.equal(await artifact.getByLabel('正文',{exact:true}).inputValue(),'完全由本人撰写。')
    assert.equal(calls.length,aiBefore)
    await button(artifact,'关闭').click()
    await list.getByText('还没有进行中的创作').waitFor()
  } finally { node.stop() }
},{pollHotspots:false})
console.log('Edge 一键创作：AI、空白、下载、回传和进行中状态均已验证')
