import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseCount, defaultPlatforms } from '../src/capability-rules.js'
import { startDemo } from '../service/demo.ts'
import { teamClock } from '../service/team-time.ts'
import { checkLegacyUpgrade } from './test-team-upgrade.mjs'
import { embeddedPool } from '../service/db.ts'
import { makingApi } from './team-making-fixture.mjs'

for (const [text,value,approximate] of [['1.2万',12000,true],['3.4K',3400,true],['3.4k',3400,true],
  ['1.5M',1500000,true],['12,345',12345,false],['12345',12345,false],['0',0,false]])
  assert.deepEqual(parseCount(text),{value,approximate})
for (const text of ['-1','','一百','1,23','9223372036854775807']) assert.equal(parseCount(text),null)

const root=await mkdtemp(join(tmpdir(),'desk-posts-'))
let demo
try {
  demo=await startDemo(root,0,{members:['甲','乙','管理员'],pollHotspots:false})
  const {pool}=demo
  await pool.query("UPDATE teams SET timezone='Asia/Shanghai' WHERE id='demo'")
  const {today}=await teamClock(pool,'demo')
  const at=offset=>new Date(Date.parse(today+'T00:00:00Z')+offset*86400000).toISOString().slice(0,10)
  const a=makingApi(demo,'甲'), b=makingApi(demo,'乙'), admin=makingApi(demo,'管理员')
  const {call,create}=a
  const artifact=await call('POST','/artifacts',{title:'冻结以前的成品',body:'读者此后能看到这里的原文。'})
  const posts='/artifacts/'+artifact.id+'/posts'
  const add=(platform,url,publishedOn,platformName)=>call('POST',posts,{platform,url,publishedOn,platformName})
  const x=await add('x','https://example.test/x/1',at(-24))
  const y=await add('x','https://example.test/x/2',at(-21))
  const lone=await add('x','https://example.test/x/3',at(-12))
  const z=await add('other','https://example.test/z',at(-12),'知乎')
  const short=await add('other','https://example.test/short',at(-10),'抖音极速版')
  const stale=await add('telegram','https://example.test/stale',at(-17))
  const old=await add('telegram','https://example.test/old',at(-65))
  const uri=id=>'/posts/'+id
  assert.equal(x.artifactVersion,artifact.version)
  assert.equal(x.contentBound,true)
  assert.equal(z.platformName,'其他 · 知乎')
  await call('POST',posts,{platform:'x',url:x.url},409)
  await call('POST',posts,{platform:'other',url:'https://example.test/no-name'},422)
  await call('POST',posts,{platform:'x',url:'https://example.test/future',publishedOn:at(1)},422)
  await call('POST',posts,{platform:'x',url:'ftp://example.test/disallowed'},422)
  await b.call('POST',posts,{platform:'x',url:'https://example.test/forbidden'},403)
  await b.call('PATCH',uri(x.id),{version:1,url:'https://example.test/changed'},403)
  await b.call('POST',uri(x.id)+'/readings',{readings:[{metric:'views',text:'0'}]},403,'foreign')
  await b.call('POST',uri(x.id)+'/remove',{version:1},403)
  const edit=await call('PATCH',uri(x.id),{version:x.version,publishedOn:at(-25)})
  assert.equal(edit.publishedOn,at(-25))
  await call('PATCH',uri(x.id),{version:x.version,url:'https://example.test/stale-version'},409)
  const readPath=uri(z.id)+'/readings'
  const batchOne={readings:[{metric:'views',text:'1.2万'},{metric:'likes',text:'0'},{metric:'comments',text:'7'}]}
  const first=await call('POST',readPath,batchOne,200,'reading-one')
  assert.deepEqual(await call('POST',readPath,batchOne,200,'reading-one'),first)
  await call('POST',readPath,{readings:[{metric:'views',text:'17'}]},409,'reading-one')
  const second=await call('POST',readPath,{readings:[
    {metric:'views',text:'13,000'},{metric:'likes',text:'10'},{metric:'comments',text:'8'}
  ]},200,'reading-two')
  assert.notEqual(first.id,second.id)
  assert.equal((await pool.query('SELECT metric FROM desk_post_readings WHERE post_id=$1',[z.id])).rowCount,6)
  assert.equal((await call('GET',readPath)).post.readingCount,2)
  await call('POST',readPath,{readings:[{metric:'views',text:'7'}]},422)
  for(const readings of [[{metric:'views',text:''}],[{metric:'unknown',text:'7'}],
    [{metric:'views',text:'7'},{metric:'views',text:'8'}]])
    await call('POST',readPath,{readings},422,'invalid-'+JSON.stringify(readings))

  // Fixed readings for hand-calculation of latest-per-metric, sparse series and period deltas.
  async function seed(post,batch,metric,value,approximate,offset) {
    await pool.query("INSERT INTO desk_post_readings(team_id,post_id,batch_id,metric,value,approximate,observed_at,recorded_by) "+
      "VALUES('demo',$1,$2,$3,$4,$5,$6,'甲')",[post.id,batch,metric,value,approximate,at(offset)+'T00:10:00Z'])
  }
  await seed(x,'past','views',100,false,-20)
  await seed(x,'inside','views',120,true,-2)
  await seed(x,'likes-only','likes',0,false,-1)
  await seed(y,'after-start','views',30,false,-13)
  await seed(y,'later','views',25,false,-4)
  await seed(lone,'single','views',5,false,-3)
  await seed(short,'zero','views',0,false,-4)
  const all=await call('GET','/posts')
  const findRow=id=>all.rows.find(row=>row.id===id)
  assert.deepEqual(findRow(x.id).latest.map(item=>[item.metric,item.value]),[['likes',0],['views',120]])
  assert.equal(findRow(x.id).readingCount,3)
  assert.equal(findRow(x.id).daysAtReading,24)
  const xTotals=all.cards.totals.find(group=>group.platform==='x')
  assert.deepEqual(xTotals.items.find(item=>item.metric==='views'),{
    metric:'views',label:'浏览',value:150,approximate:true,oldestOn:at(-4)
  })
  assert.equal(all.cards.top.find(group=>group.platform==='x').items[0].daysAtReading,23)
  assert.deepEqual(all.cards.top.find(group=>group.platform==='x').items.map(item=>item.value),[120,25,5])
  assert.deepEqual(all.cards.stale.items.map(item=>item.id),[stale.id])
  assert.ok(!all.cards.stale.items.some(item=>item.id===old.id))
  assert.equal(all.cards.counts.filter(group=>group.platform==='other').length,2)
  const period=await call('GET','/posts?platform=x&from='+at(-14)+'&to='+today)
  assert.deepEqual(period.rows.map(row=>row.id),[lone.id])
  assert.equal(period.cards.counts[0].count,1)
  assert.deepEqual(period.cards.changes[0].items.find(item=>item.metric==='views'),{
    metric:'views',label:'浏览',value:15,approximate:true,comparable:2,insufficient:1
  })
  assert.equal(period.cards.changes[0].items.find(item=>item.metric==='likes').value,null)
  assert.equal(period.cards.changes[0].items.find(item=>item.metric==='likes').insufficient,1)
  const same=await call('PATCH',uri(z.id),{version:z.version,url:z.url+'#share',publishedOn:at(-11)})
  assert.equal((await call('GET',readPath)).post.readingCount,2)
  const nextUrl='https://example.test/replacement-post'
  const reset={version:same.version,url:nextUrl}
  const conflict=await call('PATCH',uri(z.id),reset,409,'reset-warning')
  assert.equal(conflict.code,'POST_READINGS_RESET_REQUIRED')
  assert.equal((await call('GET',readPath)).batches.length,2)
  const replaced=await call('PATCH',uri(z.id),{...reset,confirmReset:true},200,'reset-confirm')
  assert.equal((await call('GET',readPath)).post.readingCount,0)
  assert.equal(replaced.url,nextUrl)
  const archived=(await pool.query('SELECT archived_at,archived_url FROM desk_post_readings WHERE post_id=$1',[z.id])).rows
  assert.equal(archived.length,6)
  assert.ok(archived.every(row=>row.archived_at&&row.archived_url===same.url))
  await call('POST',readPath,{readings:[{metric:'views',text:'33'}]},200,'new-post-reading')
  assert.equal((await call('GET',readPath)).batches.length,1)
  const newCards=(await call('GET',posts)).cards
  assert.equal(newCards.totals.find(row=>row.platformName==='其他 · 知乎').items.find(item=>item.metric==='views').value,33)
  assert.equal(newCards.changes.find(row=>row.platformName==='其他 · 知乎').items.find(item=>item.metric==='views').value,null)

  const disabled=structuredClone(defaultPlatforms)
  disabled.find(item=>item.id==='x').metrics.find(metric=>metric.id==='likes').active=false
  await admin.call('PUT','/settings/capability/platforms',{version:0,value:disabled})
  assert.ok((await call('GET',uri(x.id)+'/readings')).batches.some(batch=>batch.readings.some(item=>item.metric==='likes')))
  await call('POST',uri(x.id)+'/readings',{readings:[{metric:'likes',text:'12'}]},422,'disabled')
  const deleted=await call('POST',uri(x.id)+'/remove',{version:edit.version})
  assert.equal(deleted.removed,true)
  assert.ok((await pool.query('SELECT removed_at FROM desk_posts WHERE id=$1',[x.id])).rows[0].removed_at)
  assert.equal((await pool.query('SELECT metric FROM desk_post_readings WHERE post_id=$1',[x.id])).rowCount,3)
  assert.notEqual((await add('x',x.url,at(-20))).id,x.id)

  // A legacy sent delivery shares the calendar date rule and retains its frozen version.
  await pool.query("INSERT INTO desk_connections(id,team_id,owner_id,platform,label,target_id,secret) "+
    "VALUES('old-channel','demo','甲','telegram','旧频道','-100123','fixture')")
  await pool.query("INSERT INTO desk_deliveries(id,team_id,owner_id,artifact_id,artifact_version,connection_id,body,request_id,scheduled_at,status,actual_at,receipt) "+
    "VALUES('legacy','demo','甲',$1,1,'old-channel','旧投递单独文案','legacy',$2,'sent',NULL,$3::jsonb)",
    [artifact.id,today+'T15:10:00Z',JSON.stringify({ids:['42']})])
  await pool.query("INSERT INTO desk_observations(delivery_id,metric,boundary,observed_at,value,source) "+
    "VALUES('legacy','views',$1,$1,46,'legacy'),('legacy','likes',$1,$1,3,'legacy'),"+
    "('legacy','comments',$1,$1,NULL,'legacy'),('legacy','forwards',$1,$1,2,'legacy')",
    [today+'T16:30:00Z'])
  const legacyPath=uri(encodeURIComponent('delivery:legacy'))
  const legacy=(await call('GET',legacyPath+'/readings')).post
  assert.equal(legacy.readingCount,1)
  assert.deepEqual(new Set(legacy.latest.map(item=>item.metric)),new Set(['likes','views','forwards']))
  assert.equal(legacy.latest.find(item=>item.metric==='forwards').label,'转发')
  assert.equal(legacy.url,'https://t.me/c/123/42')
  assert.equal(legacy.unknownTime,true)
  assert.equal(legacy.own,false)
  await call('POST',legacyPath+'/readings',{readings:[{metric:'views',text:'17'}]},403,'legacy-readings')
  const dayLink=await add('x','https://example.test/today',today)
  const calendar=await call('GET','/calendar?month='+today.slice(0,7)+'&authorId='+encodeURIComponent('甲'))
  assert.ok(calendar.items.some(item=>item.key==='post:'+dayLink.id && item.day===today && item.authorId==='甲'))
  assert.ok(calendar.items.some(item=>item.key==='delivery:legacy' && item.day===today && item.unknownTime))
  await call('PATCH','/artifacts/'+artifact.id+'/handoff',{version:artifact.version,body:'后来修改的成品内容。'})
  for(const [path,kind] of [[uri(dayLink.id),'post'],[legacyPath,'delivery']]) {
    const idea=await b.call('POST',path+'/to-idea',{})
    assert.equal(idea.body,'读者此后能看到这里的原文。')
    assert.equal(idea.data.reviewSource.kind,kind)
    assert.equal(idea.data.reviewSource.artifactVersion,artifact.version)
  }
  assert.equal((await pool.query("SELECT id FROM desk_records WHERE kind='material'")).rowCount,0)
  assert.equal((await pool.query("SELECT id FROM desk_posts WHERE id='legacy'")).rowCount,0)

  const blank=await create('copy',{entry:'blank',title:'在回传前先登记'})
  const path='/makings/'+blank.id, draftPath='/drafts/'+blank.draftId
  const picking=await call('PUT',path+'/materials',{version:blank.version,materials:[]})
  const registered=await call('POST','/artifacts/'+blank.id+'/posts',{platform:'x',url:'https://example.test/link-first'})
  assert.equal(registered.contentBound,false)
  await call('POST',uri(registered.id)+'/to-idea',{},409)
  const prompting=await call('POST',path+'/prepare-return',{version:picking.version})
  const shown=await call('POST',path+'/link-prompt-shown',{version:prompting.version})
  const written=await call('PATCH',draftPath,{version:picking.draftVersion,body:'回传时第一次确定的原文。'})
  const saved=await call('POST',path+'/finalize',{version:shown.version,draftVersion:written.version})
  const linked=(await call('GET',uri(registered.id)+'/readings')).post
  assert.equal(linked.contentBound,true)
  assert.equal(linked.artifactVersion,saved.artifact.version)
  assert.equal((await call('POST',uri(registered.id)+'/to-idea',{})).body,'回传时第一次确定的原文。')

  const full=await call('POST','/artifacts',{title:'登记数量边界',body:'单独测试数量上限'})
  const fullPath='/artifacts/'+full.id
  for (let i=0;i<30;i++) {
    await call('POST',fullPath+'/posts',{platform:'x',url:'https://example.test/limit/'+i})
  }
  await call('POST',fullPath+'/posts',{platform:'x',url:'https://example.test/limit/30'},422)
  assert.equal((await pool.query('SELECT id FROM desk_posts WHERE artifact_id=$1',[full.id])).rowCount,30)
  assert.equal((await b.call('GET',fullPath)).data.handoff.publishedLinks.length,30)

  const legacyDb=await embeddedPool()
  try { await checkLegacyUpgrade(legacyDb) }
  finally { await legacyDb.end() }
  console.log('帖子：批次历史、稀疏读数、日期、其他平台分组、期间变化、旧投递、冻结版本与幂等升级通过')
} finally {
  await demo?.stop()
  await rm(root,{recursive:true,force:true,maxRetries:3})
}
