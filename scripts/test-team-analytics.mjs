import assert from 'node:assert/strict'
import { mkdir, readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { withTeamBrowser } from './team-browser-fixture.mjs'
import { refreshDashboard } from '../service/dashboard-maintenance.ts'

await withTeamBrowser(async ({instance,signIn,nav}) => {
  const {app,pool,tokens} = instance
  const actor=tokens.find(m=>m.id==='测试成员乙')
  const inject=async(method,path,payload,headers={})=>{
    const res=await app.inject({method,url:'/v1/teams/demo'+path,payload,headers:{authorization:'Bearer '+actor.token,...headers}})
    assert.equal(res.statusCode,200,res.body)
    return res.json()
  }
  const photo=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aYZkAAAAASUVORK5CYII=','base64')
  const fixtureFile=(name,bytes)=>inject('POST','/files?name='+name,bytes,{'content-type':'application/octet-stream'})
  const video=await fixtureFile('sample.mp4',await readFile(new URL('../assets/v-ink.mp4',import.meta.url)))
  const image=await fixtureFile('sample.png',photo)
  const secondImage=await fixtureFile('sample-2.png',photo)
  const {rows:[clock]}=await pool.query(`SELECT (now() AT TIME ZONE 'Asia/Shanghai')::date::text AS today,
    (date_trunc('month',now() AT TIME ZONE 'Asia/Shanghai')-interval '1 month')::date::text AS previous`)
  const mon=clock.previous.slice(0,7), today=clock.today
  const d1=mon+'-02',d2=mon+'-03'
  const old=new Date(Date.parse(clock.previous)-86400000).toISOString().slice(0,10)
  const idea=await inject('POST','/ideas',{title:'当天发布的灵感'})
  const draft=await inject('POST','/drafts',{ideaId:idea.id,title:'作品旧标题',body:'当时正文'})
  const art=await inject('POST','/drafts/'+draft.id+'/archive',{version:1})
  await pool.query("UPDATE desk_records SET first_published_at=$1 WHERE id=$2",[d2+'T14:00:00+08:00',idea.id])
  await pool.query(`INSERT INTO desk_connections(id,team_id,owner_id,platform,target_id,label,secret) VALUES
    ('wx','demo','测试成员乙','x','100','品牌 X','-'),('wt','demo','测试成员乙','telegram','-100123','团队频道','-'),
    ('lx','demo','测试成员甲','x','200','个人 X','-')`)
  await pool.query(`INSERT INTO desk_deliveries(id,team_id,owner_id,artifact_id,artifact_version,connection_id,body,request_id,scheduled_at,status,actual_at,confirmed_at,receipt,attachments)
    SELECT 'video-'||n,'demo','测试成员乙','old-'||n,1,'wx','历史视频 '||n,n::text,$1,'sent',$1,$1,jsonb_build_object('ids',jsonb_build_array((4000+n)::text)),$2::jsonb
    FROM generate_series(1,52) n`,[old+'T10:00:00+08:00',JSON.stringify([video.id])])
  for(const [id,person,connection,status,media] of [
    ['101','测试成员乙','wx','sent',[video.id]], ['102','测试成员乙','wt','sent',[image.id,secondImage.id]],
    ['103','测试成员甲','lx','sent',[]], ['104','测试成员甲','lx','failed',[]], ['105','测试成员乙','wt','cancelled',[]], ['106','测试成员乙','wt','unknown',[]]
  ]){
    await pool.query(`INSERT INTO desk_deliveries(id,team_id,owner_id,artifact_id,artifact_version,connection_id,body,request_id,scheduled_at,status,actual_at,confirmed_at,receipt,attachments)
      VALUES($1,'demo',$2,$3,1,$4,$5,$1,$6,$7,CASE WHEN $7='sent' THEN $8::timestamptz END,$8,$9::jsonb,$10::jsonb)`,
      [id,person,art.id,connection,'日历文案 '+id,d1+'T18:00:00+08:00',status,d2+'T00:01:00+08:00',JSON.stringify({ids:[id]}),JSON.stringify(media)])
  }
  for(const [day,impressions,likes] of [[d1,50,1],[d2,1050,0]]) {
    await pool.query(`INSERT INTO desk_observations(delivery_id,source,metric,boundary,observed_at,value)
      SELECT id,'x',m.field,$1,$1::timestamptz+interval '5 minutes',m.n FROM desk_deliveries
      CROSS JOIN (VALUES ('impression_count',$2::int),('like_count',$3::int),('reply_count',0),('quote_count',NULL),
        ('retweet_count',2),('bookmark_count',3)) AS m(field,n) WHERE id LIKE 'video-%'`,[day+'T00:00:00+08:00',impressions,likes])
  }
  await pool.query(`INSERT INTO desk_observations(delivery_id,source,metric,boundary,observed_at,value)
    VALUES('102','telegram','views',$1,$2,0),('102','telegram','forwards',$1,$2,NULL)`,[d2+'T00:00:00+08:00',d2+'T00:05:00+08:00'])
  await pool.query("INSERT INTO desk_collector_sources(team_id,platform,revision,configured_by) VALUES('demo','x','sample-admin-revision','管理员')")
  await pool.query("UPDATE desk_observations SET collector_revision='sample-admin-revision' WHERE metric='reply_count' AND source='x'")
  await refreshDashboard(pool)
  const memberB=await signIn('测试成员乙'),memberA=await signIn('测试成员甲')
  let missingAvatars=0
  await memberB.route('https://avatar.invalid/**',route=>{missingAvatars++;return route.abort()})
  const label=(name)=>memberB.getByLabel(new RegExp('^'+name))
  const button=(name)=>memberB.getByRole('button',{name,exact:true})
  const select=(name,value)=>memberB.getByRole('combobox',{name,exact:true}).selectOption(value)
  const countIs=(selector,n)=>memberB.waitForFunction(([css,n])=>document.querySelectorAll(css).length===n,[selector,n])
  const settings={from:d1,to:d2,owner:'me',platform:'x',target:'100',media:'video',readings:'period'}
  const oldPosts=(options={})=>inject('GET','/dashboard/posts?'+new URLSearchParams({...settings,...options}))
  const firstPage=await oldPosts({minValue:1000})
  const nextPage=await oldPosts({minValue:1000,page:1})
  assert.equal(firstPage.items.length,50)
  assert.equal(nextPage.items.length,2)
  assert.equal(firstPage.items[0].matches,52)
  assert.equal(firstPage.items[0].change,1000)
  const checked=await inject('GET','/dashboard/posts/'+encodeURIComponent(firstPage.items[0].id)+'?'+
    new URLSearchParams({from:d1,to:d2,readings:'all'}))
  assert.ok(checked.items.some(row=>row.metric==='quote_count' && row.value===null && row.collectorConfiguredBy===null))
  assert.ok(checked.items.some(row=>row.metric==='reply_count' && row.value===0 && row.collectorConfiguredBy==='管理员'))
  const zero=(await oldPosts({metric:'x.like_count',mode:'total',minValue:0})).items
  const drops=(await oldPosts({metric:'x.like_count',minValue:-1})).items
  assert.equal(zero.length,50)
  assert.equal(drops.length,50)
  assert.ok(zero.every(row=>row.total===0))
  assert.ok(drops.every(row=>row.change===-1))
  assert.deepEqual((await oldPosts({metric:'x.like_count',publishedFrom:d1,minValue:-1})).items,[])

  await nav(memberB,'日历')
  await label('月份').fill(mon)
  await select('负责人','测试成员乙'); await select('平台','x'); await select('账号或频道','100'); await select('内容类型','video')
  await memberB.getByRole('button',{name:new RegExp('^'+d2+' ')}).click()
  await memberB.getByText('日历文案 101',{exact:true}).waitFor()
  assert.equal(await label('负责人').inputValue(),'测试成员乙')
  assert.equal(await label('账号或频道').inputValue(),'100')
  assert.equal(await label('平台').inputValue(),'x')
  assert.equal(await label('内容类型').inputValue(),'video')
  const cell=memberB.getByRole('button',{name:new RegExp('^'+d2+' ')})
  assert.equal(await cell.locator('.tm-cal-avatar').count(),1)
  await memberB.waitForFunction(()=>document.querySelector('video.tm-cal-media')?.videoWidth>0)
  await select('负责人','');await select('平台','');await select('内容类型','')
  await memberB.getByText('日历文案 103',{exact:true}).waitFor()
  await countIs('.tm-cal-avatar',2)
  await memberB.waitForFunction(()=>[...document.querySelectorAll('img.tm-cal-media')].every(im=>im.naturalWidth>0)&&document.querySelectorAll('img.tm-cal-media').length===2)
  assert.equal(await cell.locator('.tm-cal-avatar').allTextContents().then(t=>t.join('')),'测测')
  assert.ok(missingAvatars>0,'需要先发生头像图片加载失败再检查回退字')
  assert.equal(await memberB.getByText(/日历文案 10[456]/).count(),0)
  assert.equal(await memberB.getByRole('link',{name:'查看原帖'}).count(),3)
  const tg=memberB.locator('article').filter({hasText:'日历文案 102'})
  assert.equal(await tg.getByRole('link').getAttribute('href'),'https://t.me/c/123/102')
  await button('看当天全部灵感').click()
  await memberB.getByLabel('灵感板').waitFor();assert.equal(await label('灵感板').inputValue(),'')
  assert.equal(await label('起始日').inputValue(),d2);assert.equal(await label('结束日').inputValue(),d2)
  await memberB.getByText('当天发布的灵感',{exact:true}).waitFor()
  console.log('通过：旧读数 API 的分页、真零、缺数、负增长与配置人；日历双人去重、头像回退、媒体解码和当日灵感。')

  await nav(memberB,'数据台'); await nav(memberA,'数据台')
  await memberA.getByText('定制我的数据台',{exact:true}).waitFor()
  assert.equal(await memberA.getByLabel(/^观察周期/).inputValue(),'today')
  const internal=memberB.getByRole('region',{name:'内部数据台',exact:true})
  const external=memberB.getByRole('region',{name:'外部数据（帖子）',exact:true})
  await internal.getByRole('heading',{name:today+' 至 '+today}).waitFor()
  assert.equal(await label('负责人').inputValue(),'')
  assert.equal(await memberB.getByLabel('平台',{exact:true}).count(),0)
  assert.equal(await memberB.getByText('X 读取月预算',{exact:true}).count(),0)
  await select('观察周期','fixed')
  await label('月份').fill(mon)
  await external.getByRole('heading',{name:'各平台读数合计'}).waitFor()
  await internal.getByText('定制我的数据台',{exact:true}).click()
  await internal.getByLabel('按类别分组',{exact:true}).check()
  await internal.getByRole('region',{name:'素材',exact:true}).waitFor()
  const pick=internal.getByRole('group',{name:'首页指标'})
  await pick.getByLabel('素材使用覆盖率',{exact:true}).check()
  await Promise.all([
    memberB.waitForResponse(response=>response.url().endsWith('/preferences') && response.request().method()==='PUT' &&
      response.request().postDataJSON()?.data.dashboard.cards.at(-2)==='coverage' && response.ok()),
    pick.getByRole('button',{name:'素材使用覆盖率 ↑'}).click()
  ])
  await select('负责人','测试成员甲')
  await internal.getByText('仅本人可查看个人值',{exact:true}).first().waitFor()
  await internal.getByText('仅显示全队数据',{exact:true}).first().waitFor()
  assert.equal(await internal.getByRole('img',{name:'素材评分构成',exact:true}).count(),0)
  const published=internal.locator('article').filter({has:memberB.getByText('发布素材数',{exact:true})}).first()
  await published.getByText('查看全员',{exact:true}).click()
  await published.getByText('测试成员乙',{exact:true}).waitFor()
  await select('负责人','')
  await select('观察周期','today')
  await Promise.all([
    memberB.waitForResponse(response=>response.url().endsWith('/preferences') && response.request().method()==='PUT' &&
      response.request().postDataJSON()?.data.dashboard.chart==='year' && response.ok()),
    select('展示周期','year')
  ])
  const figure=internal.locator('figure').filter({has:memberB.locator('figcaption',{hasText:'新增素材与他人引用'})}).first()
  await figure.getByText('展开趋势数字').click()
  const months=Number(today.slice(5,7))
  await memberB.waitForFunction(expected=>[...document.querySelectorAll('figure')].find(figure=>
    figure.querySelector('figcaption')?.textContent.includes('新增素材与他人引用'))?.querySelectorAll('tbody tr').length===expected,months)
  for (const name of ['新增素材与他人引用','素材评分构成','一键制作次数与回传率','灵感、素材和成品新增数','素材累计数'])
    await internal.getByRole('img',{name,exact:true}).waitFor()
  if (process.env.TEAM_METRICS_SCREENSHOTS) {
    await mkdir(process.env.TEAM_METRICS_SCREENSHOTS,{recursive:true})
    await memberB.screenshot({path:resolve(process.env.TEAM_METRICS_SCREENSHOTS,'数据台.png'),animations:'disabled'})
  }
  const saved=await inject('GET','/preferences')
  assert.equal(saved.data.dashboard.cards.at(-2),'coverage')
  const fresh=await signIn('测试成员乙')
  await nav(fresh,'数据台')
  await fresh.getByText('定制我的数据台',{exact:true}).click()
  assert.equal(await fresh.getByRole('group',{name:'首页指标'}).getByLabel('素材使用覆盖率',{exact:true}).isChecked(),true)
  assert.equal(await fresh.getByLabel('按类别分组',{exact:true}).isChecked(),true)
  assert.equal(await fresh.getByLabel('展示周期').inputValue(),'year')
  await fresh.getByRole('button',{name:'恢复默认'}).click()
  assert.equal(await fresh.getByLabel('展示周期').inputValue(),'month')
  assert.equal(await memberA.getByLabel('展示周期').inputValue(),'month')
  console.log('通过：外部卡、内部指标、成员级权限、查看全员、五图、年内分月、指标排序、独立保存与恢复默认。')

  await nav(memberB,'复盘')
  await memberB.getByRole('radio',{name:'帖子表现',exact:true}).click()
  const review=memberB.getByRole('region',{name:'帖子表现',exact:true})
  await review.getByLabel('起始日').fill(d1);await review.getByLabel('结束日').fill(d2)
  await select('登记人','测试成员乙');await select('平台','telegram')
  const post=review.getByRole('row').filter({hasText:'作品旧标题'})
  await post.getByRole('link',{name:'打开帖子'}).waitFor()
  await post.getByRole('button',{name:'先存为灵感',exact:true}).click()
  const capture=memberB.getByRole('dialog',{name:'灵感详情'})
  assert.equal(await capture.getByLabel('完整原话',{exact:true}).inputValue(),'当时正文')
  await capture.getByRole('button',{name:'关闭',exact:true}).click()
  await capture.waitFor({state:'detached'})
  const captures = (await pool.query("SELECT data FROM desk_records WHERE kind='idea' AND data#>>'{reviewSource,deliveryId}'='102'")).rows
  assert.equal(captures.length,1)
  assert.ok(captures.every(row => row.data.reviewSource.artifactId===art.id && row.data.reviewSource.artifactVersion===1))
  assert.equal((await pool.query("SELECT id FROM desk_records WHERE kind='material' AND data#>>'{reviewSource,deliveryId}'='102'")).rowCount,0)
  assert.ok(!(await inject('GET','/writing/rules')).items.some(r=>r.source?.deliveryId==='102'))
  await post.getByRole('button',{name:'读数历史',exact:true}).click()
  const history=memberB.getByRole('dialog',{name:'读数历史',exact:true})
  await history.locator('svg circle').first().waitFor()
  assert.ok((await history.locator('svg title').allTextContents()).some(text=>text.endsWith(' · 0')))
  assert.equal(await history.locator('svg polyline').count(),0)
  await history.getByRole('button',{name:'关闭',exact:true}).click()

  const options={from:d1,to:d2,platform:'telegram',owner:'me'}
  const {cutoff,...summary}=await inject('POST','/metrics/summary',options)
  const {cutoff:secondCutoff,...withAi}=await inject('POST','/metrics/summary',{...options,useAi:true})
  assert.ok(Date.parse(secondCutoff)>=Date.parse(cutoff))
  assert.deepEqual(withAi,summary)
  assert.equal(summary.mode,'computed')
  assert.ok(summary.facts.some(row=>row.text.includes('确认发布 1 次，涉及 1 件成品。') &&
    row.versions.some(version=>version.id===art.id && version.version===1)))
  const stamp=d2+'T09:00:00+08:00'
  const csv=['platform,postId,targetId,metric,value,observedAt',
    'telegram,102,-100123,views,0,'+stamp,'','bad,count','telegram,102,-100123,views,,'+stamp].join('\n')
  const imported=await inject('POST','/metrics/import',{csv})
  assert.deepEqual(imported.errors,[{line:4,reason:'列数与表头不同'}])
  assert.equal(imported.pending.length,1)
  assert.equal(imported.saved,1)
  const pending=imported.pending[0]
  await inject('POST','/metrics/pending/'+pending.id,{deliveryId:'102',value:'12'})
  assert.deepEqual((await inject('GET','/metrics/pending')).items,[])
  const replay=await inject('POST','/metrics/import',{csv})
  assert.equal(replay.alreadyClaimed,1)
  assert.equal(replay.unchanged,1)
  const savedViews=(await inject('GET','/posts/'+encodeURIComponent('delivery:102')+'/readings')).batches
  assert.ok(savedViews.flatMap(row=>row.readings).some(row=>row.value===12))

  for (const [method,path] of [['GET','/creator-review'],['POST','/creator-review/102/analyze']]) {
    const response=await app.inject({method,url:'/v1/teams/demo'+path,headers:{authorization:'Bearer '+actor.token}})
    assert.equal(response.statusCode,404)
  }
  console.log('通过：帖子表现的过滤、冻结正文和离散读数；旧统计忽略 useAi；CSV 错行、认领、重导及最终值；旧 AI 复盘入口已退出。')

  const admin=await signIn('管理员')
  await nav(admin,'数据台')
  await admin.getByText('定制我的数据台',{exact:true}).waitFor()
  assert.equal(await admin.getByText('X 读取月预算',{exact:true}).count(),0)
  assert.equal(await admin.getByText('容量与保存',{exact:true}).count(),0)
  const adminToken=tokens.find(member=>member.id==='管理员').token
  const adminCall=async(method,path,payload,status=200)=>{
    const response=await app.inject({method,url:'/v1/teams/demo'+path,payload,headers:{authorization:'Bearer '+adminToken}})
    assert.equal(response.statusCode,status,response.body)
    return response.json()
  }
  const budget=await adminCall('PUT','/dashboard/monitor-budget',{monthlyUsd:1.25})
  assert.equal(Math.floor((budget.remainingUsd+0.0000001)/budget.unitUsd),250)
  assert.equal((await adminCall('GET','/dashboard/capacity')).monitored,55)
  const policy='/dashboard/posts/video-1/monitor-policy'
  await adminCall('PUT',policy,{focus:'invalid'},400)
  const before=await adminCall('GET','/dashboard/posts/video-1?readings=all')
  assert.equal(before.post.focus,false)
  await adminCall('PUT',policy,{focus:true})
  const planned=await adminCall('PUT',policy,{evergreen:true})
  assert.equal(planned.focus,true)
  assert.equal(planned.evergreen,true)
  assert.equal((await adminCall('PUT',policy,{paused:true})).status,'paused')
  assert.equal((await adminCall('PUT',policy,{paused:false})).status,'planned')
  assert.equal((await adminCall('GET','/dashboard/posts/video-1?readings=all')).items.length,12)
  await adminCall('PUT','/dashboard/posts/video-1/monitor',{active:false,erase:true})
  await adminCall('GET','/dashboard/posts/video-1?readings=all',undefined,404)
  const removed=await adminCall('GET','/posts/'+encodeURIComponent('delivery:video-1')+'/readings')
  assert.equal(removed.batches.length,0)
  await refreshDashboard(pool)
  const preserved=await pool.query("SELECT delivery_id, count(*)::int AS n FROM desk_observations WHERE delivery_id IN ('video-1','video-2') GROUP BY delivery_id")
  assert.deepEqual(preserved.rows,[{delivery_id:'video-2',n:12}])
  console.log('通过：旧管理员 API 的预算、容量、设置校验、暂停恢复、单帖清理以及其他作品读数保留。')
}, {verify: verify=>async token=>{
  const member=await verify(token)
  return member.id==='测试成员甲'?{...member,avatarUrl:'https://avatar.invalid/missing.png'}:member
}})
