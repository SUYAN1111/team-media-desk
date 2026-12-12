import assert from 'node:assert/strict'
import { mkdtemp,rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { startDemo } from '../service/demo.ts'
import { fullCard } from './material-fixtures.mjs'
import { makingApi } from './team-making-fixture.mjs'
import { runTeamNativeAction } from '../src/team-native-actions.js'

const dir=await mkdtemp(join(tmpdir(),'desk-navigation-'))
let demo
try {
  demo=await startDemo(dir,0)
  const admin=makingApi(demo,'管理员'), member=makingApi(demo,'测试成员乙')
  const root='/settings/capability'
  const settings=await admin.call('GET',root)
  assert.deepEqual(settings.platforms.map(row=>row.name),['X','Telegram','小红书','公众号','抖音','视频号','B 站','其他'])
  assert.ok(settings.platforms.every(row=>!row.verified))
  const other=settings.platforms.find(row=>row.id==='other')
  assert.deepEqual(other.metrics.map(row=>[row.label,row.active]),[['浏览',true],['点赞',true],['评论',true]])
  const changedOther=settings.platforms.map(platform=>platform===other?{...platform,metrics:other.metrics.map(metric=>
    metric.id==='views'?{...metric,active:false}:metric)}:platform)
  await admin.call('PUT',root+'/platforms',{version:settings.versions.platforms,value:changedOther},422,randomUUID())
  assert.deepEqual([settings.searchUsage.used,settings.searchUsage.limit],[0,800])
  await demo.pool.query("INSERT INTO desk_usage(team_id,subject,kind,period,count) VALUES('demo','team','tavily',$1,3)",[settings.searchUsage.month])
  const quota={version:settings.versions.searchQuota,value:{tavilyMonthly:37}}
  await member.call('PUT',root+'/searchQuota',quota,403,randomUUID())
  await admin.call('PUT',root+'/searchQuota',quota,200,randomUUID())
  await admin.call('PUT',root+'/searchQuota',quota,409,randomUUID())
  const token='test-only-github-secret'
  await admin.call('PUT',root+'/githubToken',{version:settings.versions.githubToken,value:{token}},200,randomUUID())
  const {rows:[stored]}=await demo.pool.query("SELECT value FROM desk_team_settings WHERE team_id='demo' AND key='githubToken'")
  assert.ok(stored.value.sealed)
  assert.doesNotMatch(JSON.stringify(stored),new RegExp(token))
  const current=await member.call('GET',root)
  assert.deepEqual(current.githubToken,{configured:true})
  assert.deepEqual(current.searchUsage,{month:settings.searchUsage.month,used:3,limit:37})
  assert.doesNotMatch(JSON.stringify(current),new RegExp(token))
  await admin.call('PUT',root+'/githubToken',{version:current.versions.githubToken,value:{token:''}},200,randomUUID())
  assert.deepEqual((await member.call('GET',root)).githubToken,{configured:false})

  const calls=[]
  const act=(action,input={})=>runTeamNativeAction({action,input,readOnly:true,grant:{teamId:'demo',userId:'测试成员乙'},
    async request(path,options) {
      calls.push([path,options.method??'GET'])
      const response=await demo.app.inject({method:options.method??'GET',url:'/v1/teams/demo'+path,
        headers:{authorization:'Bearer '+member.token}})
      return new Response(response.body,{status:response.statusCode})
    }
  })
  const draft=await admin.call('POST','/materials/drafts',fullCard('prompt',{title:'其他作者的私有素材'}))
  const inspect=(row,version)=>act('read_record',{collection:'materials',id:row.id,...(version&&{version})})
  await assert.rejects(inspect(draft))
  const published=await admin.call('POST','/materials/'+draft.id+'/publish',{version:draft.version})
  assert.equal((await inspect(published)).id,draft.id)
  await assert.rejects(inspect(published,1))
  assert.equal((await inspect(published,published.version)).version,published.version)
  const artifact=await member.call('POST','/artifacts',{title:'聊天读取的手工帖子'})
  const manual=await member.call('POST','/artifacts/'+artifact.id+'/posts',{platform:'x',url:'https://example.test/work-post'})
  const before=(await demo.pool.query("SELECT count(*)::int AS total FROM desk_model_calls")).rows[0].total
  assert.ok((await act('list_posts',{authorId:'测试成员乙'})).rows.some(row=>row.id===manual.id))
  assert.ok(!(await act('list_posts',{authorId:'测试成员甲'})).rows.some(row=>row.id===manual.id))
  assert.ok((await act('published_calendar',{month:manual.publishedOn.slice(0,7)})).items.some(row=>row.id===manual.id))
  assert.deepEqual((await act('view_recommendations')).items,[])
  assert.ok(Array.isArray((await act('read_reviews')).issues))
  assert.ok(Array.isArray((await act('list_todos')).items))
  assert.ok(calls.every(([,method])=>method==='GET'))
  assert.equal((await demo.pool.query("SELECT count(*)::int AS total FROM desk_model_calls")).rows[0].total,before)
  console.log('通过：搜索配置权限、版本冲突、密钥加密与清除、月份计数；Work 私有素材及旧版本、帖子和日历、只读且零模型调用。')
} finally {
  await demo?.stop()
  await rm(dir,{recursive:true,force:true,maxRetries:3})
}
