import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import { withTeamBrowser } from './team-browser-fixture.mjs'
import { fakeMakingNode, makingApi } from './team-making-fixture.mjs'
import { evaluationPath, materialRef, issueTitle, problems, publishReviewMaterial, reviewReply, score } from './team-review-fixture.mjs'

const button=(scope,name)=>scope.getByRole('button',{name,exact:true})
const screenshotDir=process.env.TEAM_REVIEW_SCREENSHOTS
async function shot(page,name) {
  if (!screenshotDir) return
  await mkdir(screenshotDir,{recursive:true})
  await page.screenshot({path:resolve(screenshotDir,name+'.png'),animations:'disabled'})
}

await withTeamBrowser(async ({instance,signIn,nav})=>{
  const writer=makingApi(instance,'测试成员乙'),owner=makingApi(instance,'测试成员甲')
  const material=await publishReviewMaterial(owner,'供复盘的流程图')
  const work=await writer.create('copy',{title:'参加复盘的成品',materials:[materialRef(material)]})
  const evaluation=await writer.call('PUT',evaluationPath(work),{
    items:[score(material,'mid')],recommendation:'partial',body:problems[0]
  })
  const frozen='第一次发布时固定的正文。'
  const artifact=await writer.call('POST','/artifacts',{title:'发布原文核对',body:frozen})
  const post=await writer.call('POST','/artifacts/'+artifact.id+'/posts',{platform:'x',url:'https://example.test/reviewed-post'})
  assert.equal(post.contentBound,true)
  // Simulate a later stored version so the test distinguishes the frozen post from the latest body.
  await instance.pool.query('UPDATE desk_records SET body=$1,version=version+1 WHERE team_id=$2 AND id=$3',
    ['后续编辑正文。','demo',artifact.id])
  await writer.call('POST','/posts/'+post.id+'/readings',{readings:[{metric:'views',text:'0'}]},200,'review-browser-reading')

  const calls=[]
  const node=await fakeMakingNode(instance,'测试成员乙',{calls,respond:reviewReply})
  try {
    const memberB=await signIn('测试成员乙')
    await memberB.setViewportSize({width:1440,height:1000})
    const welcome=memberB.getByRole('dialog',{name:'你有新的待办',exact:true})
    await welcome.getByText(/有 3 条待办/).waitFor()
    await shot(memberB,'新待办')
    await button(welcome,'稍后查看').click()
    await nav(memberB,'复盘')
    await memberB.getByRole('radio',{name:'团队复盘',exact:true}).waitFor()
    await button(memberB,'生成今日复盘').click()
    await memberB.getByText('核对团队反馈中的具体问题。',{exact:true}).waitFor()
    assert.equal(calls.length,2)
    await shot(memberB,'团队复盘')

    const memberA=await signIn('测试成员甲')
    const welcomeMemberA=memberA.getByRole('dialog',{name:'你有新的待办',exact:true})
    await welcomeMemberA.getByText(/有 4 条待办/).waitFor()
    await button(welcomeMemberA,'查看待办').click()
    await button(memberA.getByRole('region',{name:'待办事项'}),issueTitle(problems[0])).click()
    const issue=memberA.locator('article').filter({has:memberA.getByRole('heading',{name:issueTitle(problems[0]),exact:true})}).last()
    await button(issue,'采纳').click()
    await issue.getByText(/已采纳 · 提醒处理 · 1 人/).waitFor()
    const detail=(await owner.call('GET','/issues')).items.find(row=>row.title===issueTitle(problems[0]))
    assert.ok(detail.adoptedAt)

    await memberB.bringToFront()
    await nav(memberB,'灵感')
    await nav(memberB,'复盘')
    const received=memberB.locator('article').filter({hasText:'已采纳 · '+issueTitle(problems[0])})
    await received.waitFor()
    await button(received,'查看原评价').click()
    const source=memberB.getByRole('dialog',{name:'原话来源 · 评价'})
    await source.getByText(problems[0],{exact:true}).waitFor()
    const sourceRow=await writer.call('GET','/review-sources/evaluation/'+evaluation.id)
    assert.equal(sourceRow.body,problems[0])
    assert.equal(sourceRow.parent.id,work.id)
    assert.doesNotMatch(await source.innerText(),/部分适合|😐/)
    await button(source,'参加复盘的成品').click()
    const attached=memberB.getByRole('dialog',{name:'成品详情'})
    assert.equal(await attached.getByLabel('标题',{exact:true}).inputValue(),'参加复盘的成品')
    await button(attached,'关闭').click()

    await memberB.getByRole('radio',{name:'帖子表现',exact:true}).click()
    const row=memberB.getByRole('row').filter({hasText:'发布原文核对'})
    await button(row,'读数历史').click()
    const history=memberB.getByRole('dialog',{name:'读数历史',exact:true})
    await history.getByText('浏览 · 0',{exact:true}).waitFor()
    assert.equal(await history.locator('svg circle').count(),1)
    assert.equal(await history.locator('svg polyline').count(),0)
    await button(history,'关闭').click()
    await shot(memberB,'帖子表现')
    await button(row,'先存为灵感').click()
    const idea=memberB.getByRole('dialog',{name:'灵感详情'})
    assert.equal(await idea.getByLabel('完整原话',{exact:true}).inputValue(),frozen)
    await button(idea,'关闭').click()
    const saved=(await instance.pool.query("SELECT body,data FROM desk_records WHERE kind='idea' AND data#>>'{reviewSource,postId}'=$1",[post.id])).rows
    assert.equal(saved.length,1)
    assert.equal(saved[0].body,frozen)
    assert.equal(saved[0].data.reviewSource.artifactVersion,artifact.version)
    assert.equal(calls.length,2,'帖子表现不调用模型')

    await nav(memberB,'热点')
    await button(memberB.getByRole('navigation',{name:'热点来源'}),'需求池').click()
    const demand=memberB.getByRole('region',{name:'需求池',exact:true})
    await demand.getByLabel('提出需求',{exact:true}).fill('需要可编辑的流程图模板')
    await button(demand,'提交需求').click()
    await demand.getByText('需要可编辑的流程图模板',{exact:true}).waitFor()
    await shot(memberB,'需求池')
    console.log('Edge：新待办弹窗、作者采纳、写意见的人回链、离散读数、冻结正文存灵感和需求池通过')
  } finally {await node.stop()}
},{keepInitialTodos:true,pollHotspots:false})
