import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startDemo } from '../service/demo.ts'
import { hotBoardKeys, hotspotBoards } from '../service/hotspot-boards.ts'
import { teamClock } from '../service/team-time.ts'
import { migrate } from '../service/db.ts'
import { makingApi,waitFor } from './team-making-fixture.mjs'

const directory=await mkdtemp(join(tmpdir(),'desk-daily-jobs-'))
const roster=['测试成员甲','测试成员乙','管理员']
const fixed=(value='not-due')=>Object.fromEntries(hotBoardKeys.map(key=>[key,value]))
let now=new Date('2026-12-01T16:15:00Z')
let demo,boardAction,manualAction
const refreshes=[],fetched=[]
try {
  demo=await startDemo(directory,0,{members:roster,pollHotspots:false,
    verify:base=>async token=>({...await base(token),teamIds:['demo','los-angeles']}),
    daily:{clockOf:(db,team)=>teamClock(db,team,now),refreshBoards:async(keys,options)=>{
      refreshes.push({keys,options})
      return boardAction?boardAction(keys,options):fixed()
    }},
    hotBoards:{fetchBoard:async key=>{
      fetched.push(key)
      return manualAction?manualAction():{asOf:new Date().toISOString(),items:[]}
    }}
  })
  const {pool}=demo
  const [memberA,memberB,admin]=roster.map(person=>makingApi(demo,person))
  await pool.query("INSERT INTO teams(id,name,timezone) VALUES('los-angeles','远端团队','America/Los_Angeles')")
  await pool.query("INSERT INTO team_members(team_id,user_id,role) VALUES('los-angeles','管理员','admin')")
  const la=makingApi({...demo,teamId:'los-angeles'},'管理员')
  const open=(actor,key)=>actor.call('POST','/daily/run',{},202,key)
  const view=async actor=>(await actor.call('GET','/daily/status')).items
  const settled=actor=>waitFor(async()=>{
    const items=await view(actor)
    return items.every(row=>['done','failed'].includes(row.status))&&items
  },'当天任务结束')
  const board=items=>items.find(item=>item.kind==='boards')

  const noRead=await memberA.call('GET','/hotspots/boards/hn')
  assert.equal(noRead.refreshing,false)
  assert.equal(refreshes.length,0)
  assert.equal(fetched.length,0)
  const concurrent=await Promise.all([open(memberA,'day-open-a'),open(memberB,'day-open-b')])
  assert.deepEqual(concurrent.map(response=>response.accepted.length).sort(),[0,3])
  const completed=await settled(admin)
  assert.equal(refreshes.length,1)
  assert.deepEqual(refreshes[0].keys,hotBoardKeys)
  assert.equal(refreshes[0].options.force,false)
  assert.equal(typeof refreshes[0].options.guard,'function')
  assert.deepEqual(board(completed).detail,{boards:fixed(),message:'无需刷新'})
  assert.equal(board(completed).day,'2026-12-01')
  assert.equal(completed.find(row=>row.kind==='retention').day,'2026-12-02')
  const claimed=concurrent.findIndex(row=>row.accepted.length>0)
  assert.deepEqual(await open(claimed===0?memberA:memberB,'day-open-'+(claimed===0?'a':'b')),concurrent[claimed])
  assert.equal(refreshes.length,1)
  await memberA.call('GET','/daily/status',undefined,403)
  await open(la,'same-utc-other-zone')
  const remote=await settled(la)
  assert.equal(board(remote).day,'2026-12-01')
  assert.equal(remote.find(row=>row.kind==='retention').day,'2026-12-01')
  assert.equal(refreshes.length,1)
  const {rows:[schema]}=await pool.query("SELECT to_regclass('desk_metric_snapshots') AS table_name")
  assert.equal(schema.table_name,null)
  const realtime=await admin.call('GET','/metrics?person=&from=2026-12-01&to=2026-12-02')
  assert.equal(realtime.items.length,29)

  now=new Date('2026-12-02T16:15:00Z')
  const started=Promise.withResolvers(),resume=Promise.withResolvers()
  boardAction=async()=>{started.resolve();await resume.promise;return {...fixed(),aihot:'failed'}}
  await open(memberA,'another-open')
  await started.promise
  const {rows:[prior]}=await pool.query("SELECT holder FROM desk_daily_jobs WHERE scope='*' AND job='boards' AND day='2026-12-02'")
  try {
    assert.deepEqual((await open(memberB,'blocked-live')).accepted,[])
    await pool.query("UPDATE desk_daily_jobs SET lease_until=now()-interval '1 second' WHERE scope='*' AND job='boards' AND day='2026-12-02'")
    assert.equal(board(await view(admin)).status,'failed')
    boardAction=async()=>({...fixed(),hn:'fetched'})
    const taken=await open(memberB,'lease-takeover')
    assert.deepEqual(taken.accepted,[{kind:'boards',day:'2026-12-02'}])
    const result=board(await settled(admin))
    assert.equal(result.attempt,2)
    assert.deepEqual(result.detail.boards,{...fixed(),hn:'fetched'})
  } finally {resume.resolve()}
  const {rows:[winner]}=await pool.query("SELECT holder,status,detail FROM desk_daily_jobs WHERE scope='*' AND job='boards' AND day='2026-12-02'")
  assert.notEqual(winner.holder,prior.holder)
  assert.equal(winner.status,'done')
  assert.equal(winner.detail.boards.hn,'fetched')

  now=new Date('2026-12-03T16:15:00Z')
  boardAction=async()=>({...fixed(),aihot:'failed'})
  await open(memberA,'upstream-failed')
  const failed=board(await settled(admin))
  assert.deepEqual([failed.status,failed.detail.boards.aihot,failed.detail.boards.hn],['failed','failed','not-due'])
  boardAction=undefined
  await open(memberB,'retry-after-failed')
  const retried=board(await settled(admin))
  assert.deepEqual([retried.status,retried.attempt,retried.detail.message],['done',2,'无需刷新'])

  await pool.query("UPDATE desk_hot_boards SET next_fetch=now()+interval '1 hour' WHERE board_key='hn'")
  const manual='/hotspots/boards/hn/refresh'
  const counted=async actor=>(await pool.query("SELECT count FROM desk_usage WHERE team_id='demo' AND subject=$1 AND kind='board-refresh:hn'",[actor])).rows[0]?.count??0
  const force=await memberA.call('POST',manual,{},200,'force-one')
  assert.equal(force.status,'fetched')
  assert.deepEqual(await memberA.call('POST',manual,{},200,'force-one'),force)
  assert.equal(fetched.length,1)
  assert.equal(await counted('测试成员甲'),1)
  manualAction=async()=>{throw Object.assign(Error('fixture failed'),{code:'ENOTFOUND'})}
  const failedManual=await memberA.call('POST',manual,{},200,'preflight-error')
  assert.equal(failedManual.status,'failed')
  assert.deepEqual(await memberA.call('POST',manual,{},200,'preflight-error'),failedManual)
  assert.equal(await counted('测试成员甲'),1)
  // IR-13: leave the recorded source failure intact, but fail before the first refund commits.
  await pool.query(`CREATE FUNCTION interrupt_board_refund() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.kind='board-refresh:hn' AND NEW.count<OLD.count THEN RAISE EXCEPTION 'fixture refund interrupted'; END IF;
    RETURN NEW; END $$`)
  await pool.query('CREATE TRIGGER interrupt_board_refund BEFORE UPDATE ON desk_usage FOR EACH ROW EXECUTE FUNCTION interrupt_board_refund()')
  const beforeCrash=fetched.length
  try {
    await memberA.call('POST',manual,{},500,'refund-interrupted')
    assert.equal(await counted('测试成员甲'),2)
  } finally {
    await pool.query('DROP TRIGGER interrupt_board_refund ON desk_usage')
  }
  const recovered=await memberA.call('POST',manual,{},200,'refund-interrupted')
  assert.equal(recovered.status,'failed')
  assert.deepEqual(await memberA.call('POST',manual,{},200,'refund-interrupted'),recovered)
  assert.equal(fetched.length,beforeCrash+1)
  assert.equal(await counted('测试成员甲'),1)

  const holding=Promise.withResolvers(),taken=Promise.withResolvers()
  manualAction=async()=>{holding.resolve();await taken.promise;return {asOf:new Date().toISOString(),items:[]}}
  const refreshing=memberA.call('POST',manual,{},200,'force-two')
  await holding.promise
  try {
    const busy=await memberB.call('POST',manual,{},200,'held-by-other')
    assert.equal(busy.status,'busy')
    assert.equal(await counted('测试成员乙'),0)
  } finally {taken.resolve()}
  assert.equal((await refreshing).status,'fetched')
  assert.equal(await counted('测试成员甲'),2)
  await memberA.call('POST',manual,{},429,'manual-three')
  assert.deepEqual(fetched,['hn','hn','hn','hn'])

  // An expired registration with no durable source outcome stays unknown and keeps its quota.
  const unknownStarted=Promise.withResolvers(),unknownReturned=Promise.withResolvers()
  manualAction=async()=>{
    unknownStarted.resolve()
    await unknownReturned.promise
    throw new Error('刷新进程未留下结果')
  }
  const unknownKey='unknown-after-expiry'
  const firstUnknown=admin.call('POST',manual,{},200,unknownKey)
  await unknownStarted.promise
  try {
    await admin.call('POST',manual,{},503,unknownKey)
    await pool.query(
      "UPDATE desk_requests SET response=jsonb_set(response,'{expiresAt}',to_jsonb('2000-01-01T00:00:00Z'::text)) WHERE team_id='demo' AND key=$1",
      [unknownKey])
    const unknown=await admin.call('POST',manual,{},200,unknownKey)
    assert.equal(unknown.status,'unknown')
    assert.deepEqual(await admin.call('POST',manual,{},200,unknownKey),unknown)
    assert.equal(await counted('管理员'),1)
    assert.equal(fetched.length,5)
  } finally {unknownReturned.resolve()}
  assert.equal((await firstUnknown).status,'unknown')
  assert.equal(await counted('管理员'),1)
  // IR-03: pause the real board writer and take over the daily claim.
  for (const [day, upstreamFails] of [['2026-12-08',false],['2026-12-09',true]]) {
    now=new Date(day+'T16:15:00Z')
    const overdue=Promise.withResolvers(),complete=Promise.withResolvers(),returned=Promise.withResolvers()
    const boards=hotspotBoards(pool,{fetchBoard:async()=>{
      overdue.resolve()
      await complete.promise
      if (upstreamFails) throw new Error('旧执行者的来源失败')
      return {asOf:new Date().toISOString(),items:[{id:'late-daily',title:'过期写入',url:'https://example.test/late-daily',rank:1}]}
    }})
    let firstDaily=true
    boardAction=async(_keys,options)=>{
      if (!firstDaily) return fixed()
      firstDaily=false
      try { return await boards.refresh(['hn'],options) }
      finally {returned.resolve()}
    }
    const boardState=async()=>(await pool.query(
      "SELECT items,as_of,revision,checked_at,error,next_fetch FROM desk_hot_boards WHERE board_key='hn'")).rows[0]
    await pool.query("UPDATE desk_hot_boards SET next_fetch=now()-interval '1 hour' WHERE board_key='hn'")
    await pool.query("UPDATE desk_hot_edition SET signature='fixture-stale-edition' WHERE singleton")
    const stable=await boardState()
    await open(memberA,'stale-board-write-'+day)
    await overdue.promise
    try {
      await pool.query("UPDATE desk_daily_jobs SET lease_until=now()-interval '1 second' WHERE scope='*' AND job='boards' AND day=$1",[day])
      await open(memberB,'win-new-board-holder-'+day)
      await settled(admin)
    } finally {complete.resolve()}
    await returned.promise
    assert.deepEqual(await boardState(),stable,'IR-03：过期执行者不能改变榜单快照或刷新状态')
    assert.equal((await pool.query("SELECT 1 FROM desk_hot_archive WHERE item->>'id'='late-daily'")).rowCount,0)
    assert.equal((await pool.query('SELECT signature FROM desk_hot_edition WHERE singleton')).rows[0].signature,'fixture-stale-edition',
      'IR-03：失去认领后不能发布聚合榜单')
  }

  // Existing M9 cache data survives repeat migrations and subsequent first-open jobs.
  await pool.query('CREATE TABLE desk_metric_snapshots (team_id text, day date, data jsonb, PRIMARY KEY(team_id,day))')
  await pool.query("INSERT INTO desk_metric_snapshots VALUES('demo','2026-12-01','{}')")
  await migrate(pool)
  await migrate(pool)
  now=new Date('2026-12-10T16:15:00Z')
  await open(memberA,'old-cache-ignored')
  await settled(admin)
  assert.deepEqual((await pool.query('SELECT day::text,data FROM desk_metric_snapshots')).rows,[{day:'2026-12-01',data:{}}])
  assert.equal((await pool.query("SELECT 1 FROM desk_daily_jobs WHERE job='dashboard'")).rowCount,0)

  console.log('每日任务：双请求与重放、跨团队和时区、过期接管、真实状态、实时指标、手动强制刷新与退款通过')
} finally {
  await demo?.stop()
  await rm(directory,{recursive:true,force:true,maxRetries:3})
}
