import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import { openBlankCopy, withTeamBrowser } from './team-browser-fixture.mjs'
import { fullCard } from './material-fixtures.mjs'
import { makingApi } from './team-making-fixture.mjs'

const button = (scope,name) => scope.getByRole('button',{name,exact:true})
const title = '需要核对的工作经验'
const note = '仅相关作者看见这句试用心得'

await withTeamBrowser(async ({instance,signIn,nav}) => {
  const creator = await signIn('测试成员乙')
  const author = await signIn('测试成员甲')
  const stranger = await signIn('管理员')
  const authorApi = makingApi(instance,'测试成员甲')
  const draft = await authorApi.call('POST','/materials/drafts',fullCard('experience',{title}))
  const material = await authorApi.call('POST','/materials/'+draft.id+'/publish',{version:draft.version})
  await creator.setViewportSize({width:1440,height:1000})
  const editor = await openBlankCopy(creator,'评价回传成品','检验素材试用',async studio => {
    await studio.getByRole('checkbox',{name:new RegExp(title)}).check()
  })
  await editor.getByLabel('正文',{exact:true}).fill('作者已完成的正文。')
  await button(editor,'回传成品').click()
  await button(creator.getByRole('dialog',{name:'登记帖子链接',exact:true}),'稍后登记').click()
  const form = creator.getByRole('dialog',{name:'填写评价',exact:true})
  await form.getByRole('radio',{name:'👎'}).check()
  assert.equal(await form.getByLabel('推荐合适吗').count(),0)
  await form.getByRole('checkbox',{name:'用不了',exact:true}).check()
  await form.getByLabel('署名文字（选填）').fill(note)
  await form.getByRole('checkbox',{name:'仅作者和管理员可见',exact:true}).check()
  assert.equal(await button(form,'保存评价').isEnabled(),false)
  await form.getByRole('group',{name:'选择文字给谁看'}).getByRole('checkbox',{name:title,exact:true}).check()
  if (process.env.TEAM_POST_SCREENSHOTS) {
    await mkdir(process.env.TEAM_POST_SCREENSHOTS,{recursive:true})
    await creator.screenshot({path:resolve(process.env.TEAM_POST_SCREENSHOTS,'评价卡.png'),animations:'disabled'})
  }
  await button(form,'保存评价').click()
  await form.waitFor({state:'detached'})
  const artifact = creator.getByRole('dialog',{name:'成品详情',exact:true})
  await button(artifact,'修改我的评价').click()
  const edit = creator.getByRole('dialog',{name:'修改我的评价',exact:true})
  assert.equal(await edit.getByRole('radio',{name:'👎'}).isChecked(),true)
  await button(edit,'稍后填写').click()

  await nav(author,'素材')
  await author.getByText(title,{exact:true}).first().click()
  const details = author.getByRole('dialog',{name:'素材详情',exact:true})
  await details.getByText('评价不足 3 份',{exact:true}).waitFor()
  await details.getByText(note,{exact:true}).waitFor()
  assert.equal(await details.getByText('疑似失效',{exact:true}).count(),1)
  assert.equal(await details.getByText(/👎 1|用不了 1/).count(),0)
  const saved = await authorApi.call('GET','/materials/'+material.id+'/reviews')
  assert.deepEqual(saved.counts,{insufficient:true,total:1})
  assert.equal(saved.items[0].body,note)
  await button(details,'关闭').click()

  await nav(stranger,'素材')
  await stranger.getByRole('radio',{name:'Top',exact:true}).click()
  await stranger.getByRole('heading',{name:'新素材体验区',exact:true}).waitFor()
  assert.equal(await button(stranger,title).count(),0)

  const trial = await authorApi.call('POST','/materials',fullCard('experience',{title:'只收到一份评价'}))
  const trialUser=makingApi(instance,'测试成员乙')
  const createRated=async (actor,material)=>{
    const work=await actor.create('copy',{entry:'blank',materials:[{id:material.id,version:material.version,usage:'instruction'}]})
    await actor.call('PUT','/artifacts/'+work.id+'/evaluation',{items:[{materialId:material.id,rating:'up',reasons:[]}]})
    return work
  }
  await createRated(trialUser,trial)
  const topMaterial=await authorApi.call('POST','/materials',fullCard('experience',{title:'有最近使用时间的榜单素材'}))
  await createRated(trialUser,topMaterial)
  await createRated(makingApi(instance,'管理员'),topMaterial)
  await stranger.reload()
  await nav(stranger,'素材')
  await stranger.getByRole('radio',{name:'Top',exact:true}).click()
  const trialCard=button(stranger,trial.title).locator('..')
  await trialCard.getByText('评价不足 3 份',{exact:false}).waitFor()
  assert.doesNotMatch(await trialCard.innerText(),/👍|好评率/)
  const topCard=button(stranger,topMaterial.title).locator('..')
  const ranking=await authorApi.call('GET','/materials/rankings')
  const lastUsedAt=ranking.top.find(row=>row.id===topMaterial.id).lastUsedAt
  const expected=new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',dateStyle:'medium',timeStyle:'short'}).format(new Date(lastUsedAt))
  await topCard.getByText('最近一次使用：'+expected,{exact:true}).waitFor()

  await nav(author,'成品')
  await author.getByText('评价回传成品',{exact:true}).first().click()
  const work = author.getByRole('dialog',{name:'成品详情',exact:true})
  await work.getByText(/来自一键创作/).waitFor()
  await button(work,'点赞').click()
  await work.getByText('点赞 1 · 测试成员甲',{exact:true}).waitFor()
  await button(work,'取消点赞').click()
  await button(work,'点赞').waitFor()
}, {pollHotspots:false})
console.log('Edge 评价：空白评价、受限文字、少样本、疑似失效、榜单排除与成品点赞通过')
