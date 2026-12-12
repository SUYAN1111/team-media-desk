import test from 'node:test'
import assert from 'node:assert/strict'
import { popularPlugins, discoverPlugins } from '../service/hotspot-sources-plugins.ts'
import { fetchHotBoard } from '../service/hotspot-sources.ts'
import { embeddedPool, migrate } from '../service/db.ts'
import { archiveHotBoard } from '../service/hotspot-search.ts'
import { hotspotBoards } from '../service/hotspot-boards.ts'
import { selectHotTopics } from '../service/hotspot-selection.ts'

const now = new Date(), asOf = now.toISOString()
const json = data => Response.json(data)
const popularRow = i => ({rank:i+1,packageName:'plugin-'+i,name:'插件 '+i,week:100-i,official:{week:100-i},mirror:{week:0},url:'https://www.dsh.so/artifact/'+i})

test('popular: one request, only thirty saved, original ranks and zero/missing values remain distinct', async () => {
  let calls=0
  const result = await popularPlugins(async () => { calls++; return json({generatedAt:asOf,items:Array.from({length:100},(_,i)=>popularRow(i))}) })
  assert.equal(calls,1); assert.equal(result.items.length,30)
  assert.equal(result.items.at(-1).rank,30)
  assert.match(result.items[0].metricNote,/镜像 0/)
  assert.equal(result.items[0].attribution.generatedAt,asOf)
  assert.equal(result.nextRefreshSeconds,21600)
  await assert.rejects(popularPlugins(async()=>json({items:[]})),/更新时间/)
})

function catalog(i, lane) {
  return {id:lane+'-'+i,name:lane+' 插件 '+i,owner:'author-'+Math.floor(i/3),description:'整理资料',
    package:{source:'npm',name:lane+'-'+i,version:'1.0'},metrics:{stars:i<6?10:200},
    timestamps:{listedAt:'2026-09-01T00:00:00Z'},links:{detail:'https://dshpluginhub.dev/zh/plugins/'+lane+'-'+i,
      repository:'https://github.com/author-'+Math.floor(i/3)+'/'+lane+'-'+i}}
}
test('discovery: four bounded searches, author cap takes precedence over filling twenty slots, no artificial ranks', async()=>{
  let calls=0
  const result = await discoverPlugins(async url=>{
    calls++; const p=new URL(url).searchParams
    assert.equal(p.get('per_page'),'25')
    return json({items:Array.from({length:30},(_,i)=>catalog(i,p.get('q')||'new'))})
  },undefined,now)
  // This fixture has only nine authors: the cap takes precedence over filling twenty slots.
  assert.equal(calls,4); assert.equal(result.items.length,18)
  assert.equal(new Set(result.items.map(r=>r.id)).size,18)
  const owners={}
  for (const r of result.items) {
    assert.equal(r.rank,undefined); assert.equal(r.publishedAt,undefined)
    const owner=r.repo.split('/')[0]; owners[owner]=(owners[owner]||0)+1
  }
  assert.ok(Object.values(owners).every(n=>n<=2))
  assert.ok(result.items.some(r=>r.totalStars<100))
  const edition=selectHotTopics({'dsh-discover':result},{},now)
  assert.ok(!edition.items.some(r=>/前十|现列第|新发现第/.test(r.reason)))
})
test('discovery: failed lanes do not hide successful cards; all failures are explicit', async()=>{
  let calls=0
  const result=await discoverPlugins(async url=>{
    calls++
    if(new URL(url).searchParams.has('q')) throw new Error('offline')
    return json({items:[catalog(0,'new')]})
  },undefined,now)
  assert.equal(calls,7); assert.equal(result.items.length,1)
  assert.match(result.notice,/部分来源/); assert.equal(result.nextRefreshSeconds,1800)
  await assert.rejects(discoverPlugins(async()=>{throw new Error('offline')}),/插件新发现/)
})
test('HN: at most thirty details, concurrency four, keep original ranks after a failed item', async()=>{
  let calls=0,active=0,peak=0
  const result=await fetchHotBoard('hn',async url=>{
    calls++
    if(url.endsWith('topstories.json')) return json(Array.from({length:500},(_,i)=>i+1))
    const id=Number(/item\/(\d+)/.exec(url)[1]); assert.ok(id<=30)
    active++; peak=Math.max(peak,active)
    await new Promise(resolve=>setTimeout(resolve,2)); active--
    if(id===2) throw new Error('offline')
    return json({id,title:'HN '+id,time:Math.floor(now.getTime()/1000),score:10})
  })
  assert.equal(calls,32); assert.ok(peak<=4); assert.equal(result.items.length,29)
  assert.equal(result.items[1].rank,3); assert.match(result.notice,/1 条暂未取得/)
  assert.equal(result.nextRefreshSeconds,300)
  await assert.rejects(fetchHotBoard('hn',async url=>url.endsWith('topstories.json')?json([1]):Promise.reject(new Error('offline'))),/详情暂时无法读取/)
})

test('migration, bounded archive, failed refresh retains cache, old board links resolve', async()=>{
  const pool=await embeddedPool()
  let boards
  try {
    await migrate(pool)
    await pool.query("INSERT INTO desk_hot_boards(board_key) VALUES ('dsh-downloads')")
    await pool.query("INSERT INTO desk_hot_npm_samples VALUES (current_date,'old-package','{}')")
    await pool.query("INSERT INTO desk_hot_npm_periods(period_end) VALUES (current_date)")
    const many=Array.from({length:500},(_,i)=>({id:String(i),title:'item '+i,url:'https://example.org/'+i}))
    await pool.query("UPDATE desk_hot_boards SET items=$1::jsonb,as_of=now() WHERE board_key='hn'",[JSON.stringify(many)])
    await migrate(pool)
    assert.equal((await pool.query('SELECT * FROM desk_hot_npm_samples')).rows.length,0)
    assert.equal((await pool.query("SELECT * FROM desk_hot_boards WHERE board_key='dsh-downloads'")).rows.length,0)
    assert.equal((await pool.query("SELECT items FROM desk_hot_boards WHERE board_key='hn'")).rows[0].items.length,30)
    await archiveHotBoard(pool,'dsh-discover',many,asOf)
    await archiveHotBoard(pool,'dsh-popular',many,asOf)
    assert.equal(Number((await pool.query("SELECT count(*) AS n FROM desk_hot_archive WHERE source_key='dsh'")).rows[0].n),300)
    await archiveHotBoard(pool,'hn',many,asOf)
    assert.equal(Number((await pool.query("SELECT count(*) AS n FROM desk_hot_archive WHERE board_key='hn'")).rows[0].n),300)
    await archiveHotBoard(pool,'hn',[{id:'expired',title:'old'}],new Date(now.getTime()-15*86400000))
    assert.equal((await pool.query("SELECT * FROM desk_hot_archive WHERE item_id='expired'")).rows.length,0)
    let fail=false,calls=[]
    boards=hotspotBoards(pool,{fetchBoard:async key=>{
      calls.push(key)
      if(fail) throw new Error('temporary failure')
      return {asOf,items:[{id:'kept',provider:'DSH',source:'DSH',title:'已取得插件',url:'https://example.org/kept'}],nextRefreshSeconds:21600}
    }})
    await boards.refresh(['dsh-popular'])
    const first=await boards.read('dsh-downloads')
    assert.equal(first.boardKey,'dsh-popular'); assert.equal(first.items[0].id,'kept')
    assert.ok(Date.parse(first.nextCheckAt)-Date.now()>21500*1000)
    fail=true
    await pool.query("UPDATE desk_hot_boards SET next_fetch=now() WHERE board_key='dsh-popular'")
    await boards.refresh(['dsh-popular'])
    const failed=await boards.read('dsh-popular')
    assert.equal(failed.items[0].id,'kept'); assert.match(failed.error,/temporary failure/)
    assert.equal(failed.pending,false); assert.equal(failed.refreshing,false)
    assert.deepEqual(calls,['dsh-popular','dsh-popular'])
    await migrate(pool)
    assert.equal((await boards.read('dsh-popular')).items[0].id,'kept')
  } finally { await boards?.close(); await pool.end() }
})
