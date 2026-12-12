import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import { withTeamBrowser } from './team-browser-fixture.mjs'
import { makingApi, waitFor } from './team-making-fixture.mjs'
import { fullCard } from './material-fixtures.mjs'

const button=(scope,name)=>scope.getByRole('button',{name,exact:true})
const fetched=[],searched=[]
const screenshots=process.env.TEAM_DAILY_SCREENSHOTS
async function save(page,name) {
  if (!screenshots) return
  await mkdir(screenshots,{recursive:true})
  await page.screenshot({path:resolve(screenshots,name+'.png'),animations:'disabled'})
}

await withTeamBrowser(async ({instance,signIn,nav})=>{
  const {pool}=instance
  await pool.query("UPDATE desk_hot_boards SET next_fetch=now()+interval '1 day'")
  const admin=makingApi(instance,'管理员')
  await admin.call('PUT','/hotspots/directions/topics',{scope:'team',label:'browser sample'})
  const page=await signIn('测试成员乙')
  await page.setViewportSize({width:1440,height:1000})
  await page.locator('nav button').first().waitFor()
  await waitFor(async()=> (await pool.query("SELECT 1 FROM desk_daily_jobs WHERE job='boards' AND status='done'")).rowCount,
    '首次打开完成榜单检查')
  assert.equal((await pool.query("SELECT to_regclass('desk_metric_snapshots') AS name")).rows[0].name,null)
  assert.equal((await pool.query("SELECT 1 FROM desk_daily_jobs WHERE job='dashboard'")).rowCount,0)
  const metrics=await admin.call('GET','/metrics?person=')
  assert.equal(metrics.items.length,29)
  assert.equal(metrics.items.find(item=>item.id==='materialsPublished').value,0)
  assert.match(new URL(page.url()).pathname,/^\/$/)
  assert.deepEqual(fetched,[],'不到期的榜单不发请求')
  assert.deepEqual(searched,[],'打开时不搜索方向')
  assert.equal((await pool.query("SELECT 1 FROM desk_ai_runs")).rowCount,0)

  await admin.call('POST','/materials',fullCard('experience',{title:'首开维护之后发布的素材'}))
  await nav(page,'数据台')
  const publications=page.locator('article').filter({has:page.getByText('发布素材数',{exact:true})})
  await publications.getByRole('heading',{name:'1',exact:true}).waitFor()
  await nav(page,'设置')
  assert.equal(await page.getByRole('region',{name:'数据库容量'}).count(),0)
  await nav(page,'热点')
  const sources=page.getByRole('navigation',{name:'热点来源'})
  await button(sources,'Hacker News').click()
  await button(page,'刷新本榜').click()
  await page.getByText('已刷新',{exact:true}).waitFor()
  await page.getByRole('button',{name:'Edge 手动刷新结果',exact:true}).waitFor()
  assert.deepEqual(fetched,['hn'])
  const direction=page.getByRole('region',{name:'按方向找热点'})
  await direction.getByText('本月团队已用 0/800 · 你今天已用 0/10',{exact:true}).waitFor()
  await button(direction,'按启用主题找一批').click()
  await direction.getByText('本月团队已用 0/800 · 你今天已用 1/10',{exact:true}).waitFor({timeout:15000})
  await button(direction,'fixtures/browser-sample').waitFor()
  assert.deepEqual(searched.sort(),['api.github.com','dshpluginhub.dev'])
  assert.equal((await pool.query("SELECT shown FROM desk_direction_exposures")).rows[0].shown,true)
  await save(page,'热点搜索额度和刷新')

  await pool.query("UPDATE desk_daily_jobs SET detail=$1::jsonb WHERE job='boards'",[JSON.stringify({
    boards:{hn:'fetched','github-day':'fetched'},
    acquisitions:{hn:{via:'member'},'github-day':{via:'server'}}
  })])
  const owner=await signIn('管理员')
  await owner.setViewportSize({width:1440,height:1000})
  await nav(owner,'设置')
  const capacity=owner.getByRole('region',{name:'数据库容量'})
  await capacity.getByText(/数据库已用 [0-9.]+ MB \/ 10,240 MB/).waitFor()
  await capacity.getByText(/固定榜单 · 已完成/).click()
  await capacity.getByText('Hacker News · 已刷新 · 由成员宿主获取',{exact:true}).waitFor()
  await capacity.getByText('GitHub 日榜 · 已刷新 · 由服务器获取',{exact:true}).waitFor()
  assert.equal(await capacity.locator('details').count(),3)
  await capacity.scrollIntoViewIfNeeded()
  await save(owner,'容量与每日任务')
  await owner.getByText('搜索',{exact:true}).click()
  const tavily=owner.getByLabel('新 Tavily 密钥')
  await tavily.waitFor()
  assert.equal(await tavily.getAttribute('type'),'password')
  assert.equal(await tavily.inputValue(),'')
  await tavily.scrollIntoViewIfNeeded()
  await save(owner,'Tavily密钥设置')
  console.log('Edge：首开维护、实时数据台、手动刷新、搜索额度、榜单执行方、Tavily 设置和容量通过')
},{
  pollHotspots:false,
  hotBoards:{fetchBoard:async key=>{
    fetched.push(key)
    return {asOf:new Date().toISOString(),items:[{id:'daily-hn',title:'Edge 手动刷新结果',url:'https://example.test/test-board',
      provider:'Hacker News',source:'Hacker News',rank:1}]}
  }},
  directionSearch:{tavilyConfigured:()=>false,request:async input=>{
    const host=new URL(input).host
    searched.push(host)
    return Response.json({items:host==='api.github.com'?[{private:false,full_name:'fixtures/browser-sample',
      html_url:'https://github.com/fixtures/browser-sample',description:'browser sample'}]:[]})
  }}
})
