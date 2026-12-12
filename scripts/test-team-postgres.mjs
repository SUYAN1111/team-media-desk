import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { cp, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { Pool } from 'pg'
import { migrate } from '../service/db.ts'
import { makeApp } from '../service/app.ts'
import { seal, unseal } from '../service/jobs-platform.ts'
import { checkCapacityThreshold } from './team-capacity-fixture.mjs'
import { checkTwoDaysAtScale } from './team-scale-fixture.mjs'
import { checkRoleAtCommit } from './team-role-fixture.mjs'
import { checkReleaseEntrypoints } from './team-runtime-fixture.mjs'
import { checkLegacyUpgrade } from './test-team-upgrade.mjs'
import { consume, refund } from '../service/usage.ts'
import { fullCard } from './material-fixtures.mjs'
import { fakeMakingNode, makingApi, waitFor } from './team-making-fixture.mjs'
import { reviewReply } from './team-review-fixture.mjs'
import { upsertMissingDemand } from '../service/demands.ts'
import { collectOrphanFiles } from '../service/file-retention.ts'
import { githubToken } from '../service/team-settings.ts'

const exec = promisify(execFile)
const dir = process.env.TEAM_PG_BIN
assert.ok(dir, '设置 TEAM_PG_BIN 为独立 PostgreSQL 17 二进制目录')
const root = await mkdtemp(join(tmpdir(), 'desk-pg-restore-'))
const user = 'desk_qa', password = randomBytes(24).toString('hex')
const env = { ...process.env, PGPASSWORD: password, PGCLIENTENCODING: 'UTF8' }
function pg(name, args) {
  if (name === 'pg_ctl') return new Promise((resolve,reject) => {
    const child = spawn(join(dir, process.platform === 'win32' ? 'pg_ctl.exe' : 'pg_ctl'), args, {env,windowsHide:true,cwd:root,stdio:'ignore'})
    child.once('error',reject)
    child.once('exit',code=>code===0?resolve():reject(Error('pg_ctl exited '+code)))
  })
  return exec(join(dir, name + (process.platform === 'win32' ? '.exe' : '')), args, {env, windowsHide:true, cwd:root})
}
async function port() {
  const server = createServer()
  await new Promise((ok, fail) => server.once('error',fail).listen(0,'127.0.0.1',ok))
  const number = server.address().port
  await new Promise(ok => server.close(ok))
  return number
}
let running, pool, app
async function start(name) {
  const data = join(root,name), p = await port()
  await pg('initdb', ['-D',data,'-U',user,'-E','UTF8','--locale=C','--auth=scram-sha-256','--pwfile',join(root,'pwd')])
  await pg('pg_ctl', ['-w','-D',data,'-l',join(root,name+'.log'),'-o','-h 127.0.0.1 -p '+p,'start'])
  running = data
  pool = new Pool({host:'127.0.0.1',port:p,user,password,database:'postgres'})
  const v = Number((await pool.query('SHOW server_version_num')).rows[0].server_version_num)
  assert.ok(v >= 170000 && v < 180000,'需要 PostgreSQL 17')
  return ['-h','127.0.0.1','-p',String(p),'-U',user,'-d','postgres']
}
async function stop() {
  if (app) { await app.close(); app = null }
  if (pool) { await pool.end(); pool = null }
  if (running) { await pg('pg_ctl',['-D',running,'-m','fast','-w','stop']); running = null }
}
const verify = async id => ({id,teamIds:['A']})
const req = (method,path,actor,body,extra={}) => app.inject({method,url:'/v1/teams/A'+path,headers:{authorization:'Bearer '+actor,...extra},payload:body})
async function ok(method,path,actor,body,extra) {
  const result = await req(method,path,actor,body,extra)
  assert.equal(result.statusCode,200,result.body)
  return result.json()
}
const keyPath = join(root,'app.key'), backup = join(root,'backup')
try {
  await mkdir(backup)
  await writeFile(join(root,'pwd'),password,{mode:0o600})
  await writeFile(keyPath,randomBytes(32).toString('base64'),{mode:0o600})
  process.env.TEAM_MEDIA_SECRET_KEY = await readFile(keyPath,'utf8')
  process.env.TEAM_LOCAL_FILES = join(root,'live-objects')
  const src = await start('source')
  console.log('Temporary PostgreSQL 17 source started')
  // Run the CloudBase bootstrap twice against one isolated database, outside the backup fixture.
  await pool.query('CREATE DATABASE cloudbase_rounds')
  const cloudbaseUrl = 'postgresql://' + user + ':' + password + '@127.0.0.1:' + pool.options.port + '/cloudbase_rounds'
  for (const round of [1, 2]) {
    const result = await exec(process.execPath, ['--import', 'tsx', '--test', '--test-name-pattern=team initialization',
      'test/team-cloudbase.test.js'], {windowsHide:true, env:{...env, TEAM_TEST_CLOUDBASE_DATABASE_URL:cloudbaseUrl}})
    console.log('N01 cloudbase_rounds, process ' + round + '/2\n' + result.stdout.trim())
  }
  await pool.query('CREATE DATABASE capability_legacy')
  const legacy = new Pool({ host: '127.0.0.1', port: pool.options.port, user, password,
    database: 'capability_legacy', max: 20 })
  try {
    await checkLegacyUpgrade(legacy, true)
    const quota = ['legacy', 'team', 'tavily', '2026-12']
    assert.equal(await consume(legacy, ...quota, 1, 2), false)
    assert.equal((await legacy.query('SELECT count FROM desk_usage')).rowCount, 0)
    const raced = await Promise.all(Array.from({ length: 20 }, () => consume(legacy, ...quota, 10)))
    assert.equal(raced.filter(Boolean).length, 10)
    assert.equal((await legacy.query('SELECT count FROM desk_usage')).rows[0].count, 10)
    await refund(legacy, ...quota)
    assert.equal(await consume(legacy, ...quota, 10), true)
    console.log('PASS PostgreSQL: 两连接并发升级，二十连接争用十份额度')
  } finally { await legacy.end() }
  if (process.env.TEAM_PRIOR_PACKAGE) {
    for (const file of ['schema','core','jobs','creation','extras']) {
      const old = await exec('tar',['-xOf',process.env.TEAM_PRIOR_PACKAGE,'package/service/'+file+'.sql'],{windowsHide:true,encoding:'utf8'})
      await pool.query(old.stdout)
    }
  } else { await migrate(pool) }
  await pool.query("INSERT INTO teams(id,name) VALUES('A','Test'); INSERT INTO team_members(team_id,user_id,role) VALUES('A','memberA','admin'),('A','memberB','admin'),('A','memberD','member')")
  await pool.query("INSERT INTO desk_connections(id,team_id,owner_id,platform,label,target_id,secret) VALUES('bot','A','memberA','telegram','QA','-10001',$1)",[seal({token:'synthetic-backup-check'})])
  await pool.query("INSERT INTO desk_deliveries(id,team_id,owner_id,artifact_id,artifact_version,connection_id,body,request_id,scheduled_at,status,receipt,actual_at) VALUES('legacy','A','memberA','old-artifact',1,'bot','historic body','old',now(),'sent',$1,'2024-01-31 16:40+00')",[{ids:['88'],sentAt:'2024-01-31T15:55:00Z'}])
  await Promise.all([migrate(pool),migrate(pool)])
  app = await makeApp(pool,verify)
  await checkRoleAtCommit(pool, app)
  const publicationRace = await Promise.all(['memberA','memberD'].map(async member => ({
    member, card:await ok('POST','/materials/drafts',member,fullCard('skill',{
      title:'并发发布 '+member,data:{materialUrl:'https://example.org/postgres-race'}
    }))
  })))
  const results = await Promise.all(publicationRace.map(({member,card})=>
    req('POST','/materials/'+card.id+'/publish',member,{version:card.version},{'idempotency-key':'race-material'})))
  assert.deepEqual(results.map(result=>result.statusCode).sort(),[200,409])
  const winner=results.findIndex(result=>result.statusCode===200)
  const loser=1-winner
  assert.deepEqual(results[loser].json(),{code:'DUPLICATE_ENTRY',
    duplicate:{id:publicationRace[winner].card.id,title:publicationRace[winner].card.title,authorId:publicationRace[winner].member}})
  const { rows:states }=await pool.query(
    "SELECT id,data#>>'{card,state}' AS state FROM desk_records WHERE team_id='A' AND kind='material' ORDER BY id")
  assert.equal(states.length,2)
  assert.equal(states.find(row=>row.id===publicationRace[winner].card.id).state,'published')
  assert.equal(states.find(row=>row.id===publicationRace[loser].card.id).state,'draft')
  assert.equal((await pool.query("SELECT source_id FROM desk_activity WHERE team_id='A' AND metric='materials'")).rowCount,1)
  assert.equal((await req('GET','/materials/'+publicationRace[winner].card.id+'/versions/1',publicationRace[loser].member)).statusCode,404)
  console.log('PASS PostgreSQL: 跨成员并发发布相同入口，只有一条发布活动，旧草稿版本依然私有')
  const sharedMaterial=await ok('POST','/materials/drafts','memberA',fullCard('experience',{title:'并发标记的素材'}))
  const publishedMaterial=await ok('POST','/materials/'+sharedMaterial.id+'/publish','memberA',{version:sharedMaterial.version})
  const works=await Promise.all(['memberB','memberD'].map(async member=>{
    const making=await ok('POST','/makings',member,{title:'并发标记 '+member,brief:'核对标记写入',format:'copy',entry:'blank'},
      {'idempotency-key':'m5-flag-'+member})
    const path='/makings/'+making.id+'/materials'
    await ok('PUT',path,member,{version:making.version,
      materials:[{id:publishedMaterial.id,version:publishedMaterial.version,usage:'instruction'}]})
    return {member,id:making.id}
  }))
  const scores=await Promise.all(works.map(({member,id})=>ok('PUT','/artifacts/'+id+'/evaluation',member,{
    items:[{materialId:publishedMaterial.id,rating:'down',reasons:['用不了']}]
  })))
  assert.ok(scores.every(score=>score.items[0].rating==='down'))
  const flags=await pool.query("SELECT flag,material_version FROM desk_material_flags WHERE team_id='A' AND material_id=$1 AND cleared_at IS NULL",
    [publishedMaterial.id])
  assert.deepEqual(flags.rows,[{flag:'broken',material_version:publishedMaterial.version}])
  console.log('PASS PostgreSQL: 两位成员并发提交评价，各自写入评分，只生成一个当前版本标记')
  const evalPath='/artifacts/'+works[0].id+'/evaluation'
  const feedback=await ok('PUT',evalPath,works[0].member,{version:scores[0].version,
    items:scores[0].items,body:'第一次写下的说明'})
  const firstText=(await pool.query('SELECT first_text_at FROM desk_evaluations WHERE team_id=$1 AND id=$2',['A',feedback.id])).rows[0].first_text_at
  assert.ok(firstText)
  await ok('PUT',evalPath,works[0].member,{version:feedback.version,items:feedback.items,body:''})
  await pool.query('UPDATE desk_evaluations SET first_text_at=NULL WHERE team_id=$1 AND id=$2',['A',feedback.id])
  await migrate(pool)
  await migrate(pool)
  const upgradedText=(await pool.query('SELECT first_text_at FROM desk_evaluations WHERE team_id=$1 AND id=$2',['A',feedback.id])).rows[0].first_text_at
  assert.equal(upgradedText.toISOString(),firstText.toISOString())
  const dashboard=await ok('GET','/metrics?ids=textFeedback,usedBySelf,cardVersions','memberA')
  assert.deepEqual(dashboard.items.map(({id,value})=>[id,value]),[['textFeedback',1],['usedBySelf',0],['cardVersions',[]]])
  console.log('PASS PostgreSQL: 数据台 29 项注册，文字首次时间可由评价历史重建，连续升级两次一致')
  const blankInput={title:'并发空白文案',brief:'测试同一次写入',format:'copy',entry:'blank'}
  const blank=await Promise.all([1,2,3].map(()=>ok('POST','/makings','memberA',blankInput,{'idempotency-key':'m4-blank'})))
  assert.ok(blank.every(item=>item.id===blank[0].id && item.draftId===blank[0].draftId))
  assert.equal((await pool.query("SELECT id FROM desk_records WHERE team_id='A' AND data#>>'{making,artifactId}'=$1",[blank[0].id])).rowCount,1)
  const ai=await ok('POST','/makings','memberA',{...blankInput,title:'并发生成',entry:'ai'},{'idempotency-key':'m4-ai'})
  const flow='/makings/'+ai.id
  const selected=await ok('PUT',flow+'/materials','memberA',{version:ai.version,materials:[]})
  const planned=await ok('PATCH',flow+'/plan','memberA',{version:selected.version,plan:{format:'copy',t5:{
    title:'并发生成',coverText:'',outline:['第一段'],facts:[],rulesApplied:[],promptVariables:{},length:80
  }}})
  const confirmed=await ok('POST',flow+'/confirm-plan','memberA',{version:planned.version})
  const queued=await Promise.all(['a','b'].map(key=>
    req('POST',flow+'/generate','memberA',{version:confirmed.version},{'idempotency-key':'m4-queue-'+key})))
  assert.deepEqual(queued.map(result=>result.statusCode).sort(),[200,409])
  const job=queued.find(result=>result.statusCode===200).json()
  assert.equal((await pool.query("SELECT id FROM generation_queue WHERE team_id='A' AND options->>'makingId'=$1",[ai.id])).rowCount,1)
  await ok('POST','/generations/'+job.id+'/cancel','memberA',{})
  const planAgain=await ok('GET',flow,'memberA')
  assert.equal(planAgain.stage,'plan')
  assert.equal(planAgain.planConfirmedVersion,confirmed.planVersion)
  console.log('PASS PostgreSQL: 空白创作重放只建一份草稿，两个窗口生成只入队一次，取消保持确认版本')
  await checkReviewAndDemandClaims()
  await checkFileRetentionLocks()
  const idea = await ok('POST','/ideas','memberA',{title:'restore',body:'text'})
  const copies = await Promise.all([1,2].map(()=>ok('POST','/ideas/'+idea.id+'/copy','memberD',{}, {'idempotency-key':'copy-one'})))
  assert.equal(copies[0].id,copies[1].id)
  const races = await Promise.all(['first','second'].map(title=>req('PATCH','/ideas/'+idea.id,'memberA',{version:1,title})))
  assert.deepEqual(races.map(r=>r.statusCode).sort(),[200,409])
  const tokenFixture='fixture-restored-github'
  const {versions}=await ok('GET','/settings/capability','memberA')
  const configured=await ok('PUT','/settings/capability/githubToken','memberA',{token:tokenFixture,version:versions.githubToken})
  assert.deepEqual(configured.value,{configured:true})
  assert.equal(await githubToken(pool,'A'),tokenFixture)
  const changes = await Promise.all([['memberA','memberB'],['memberB','memberA']].map(([actor,target])=>req('PUT','/members/'+target,actor,{role:'member'})))
  assert.deepEqual(changes.map(r=>r.statusCode).sort(),[200,403])
  const bytes = Buffer.from('media-restore-checked')
  const file = await ok('POST','/files?name=cover.txt','memberA',bytes,{'content-type':'application/octet-stream'})
  assert.equal((await req('GET','/files/'+file.id,'memberD')).statusCode,404)
  const draft = await ok('POST','/drafts','memberA',{ideaId:idea.id,title:'frozen',body:'original version',data:{attachments:[file.id]}})
  const artifact = await ok('POST','/drafts/'+draft.id+'/archive','memberA',{version:draft.version})
  const calendar = (await ok('GET','/calendar?month=2024-01','memberD')).items
  assert.equal(calendar[0].day,'2024-01-31')
  await pg('pg_dump',[...src,'-Fc','--file',join(backup,'desk.dump')])
  await cp(process.env.TEAM_LOCAL_FILES,join(backup,'objects'),{recursive:true})
  await cp(keyPath,join(backup,'key'))
  await stop()
  const dst = await start('restored')
  await pg('pg_restore',[...dst,'--exit-on-error','--no-owner','--no-acl',join(backup,'desk.dump')])
  await cp(join(backup,'objects'),join(root,'restored-objects'),{recursive:true})
  process.env.TEAM_LOCAL_FILES = join(root,'restored-objects')
  process.env.TEAM_MEDIA_SECRET_KEY = await readFile(join(backup,'key'),'utf8')
  await migrate(pool)
  app = await makeApp(pool,verify)
  assert.equal((await ok('GET','/artifacts/'+artifact.id+'/versions/1','memberD')).body,'original version')
  assert.equal((await req('GET','/drafts/'+draft.id,'memberD')).statusCode,404)
  const media = await req('GET','/files/'+file.id,'memberD')
  assert.equal(media.statusCode,200); assert.deepEqual(media.rawPayload,bytes)
  const range = await req('GET','/files/'+file.id,'memberD',undefined,{range:'bytes=-7'})
  assert.equal(range.statusCode,206); assert.equal(range.body,'checked')
  assert.deepEqual((await ok('GET','/calendar?month=2024-01','memberD')).items,calendar)
  const encrypted = (await pool.query("SELECT secret FROM desk_connections WHERE id='bot'")).rows[0].secret
  assert.ok(!encrypted.includes('synthetic-backup-check'))
  assert.equal(unseal(encrypted).token,'synthetic-backup-check')
  const {rows:[github]}=await pool.query("SELECT value FROM desk_team_settings WHERE team_id='A' AND key='githubToken'")
  assert.ok(github.value.sealed&&!github.value.sealed.includes(tokenFixture))
  assert.equal(await githubToken(pool,'A'),tokenFixture)
  await checkReleaseEntrypoints(pool,'postgres://'+user+':'+password+'@127.0.0.1:'+dst[3]+'/postgres',await port())
  console.log('PostgreSQL monitoring threshold:',await checkCapacityThreshold(pool))
  console.log('Two synthetic days at scale:',await checkTwoDaysAtScale(pool,app))
  console.log('PASS PostgreSQL '+(await pool.query('SHOW server_version')).rows[0].server_version+' migration, concurrent writes and admin roles, pg_dump → new cluster → pg_restore, historical calendar, frozen version, private files and encryption key')
} finally {
  await stop()
  await rm(root,{recursive:true,force:true,maxRetries:3})
}

async function checkReviewAndDemandClaims() {
  const members=['memberB','memberD']
  const api={app,teamId:'A',tokens:members.map(id=>({id,token:id}))}
  const artifact=await ok('POST','/artifacts','memberB',{title:'复盘并发成品',body:'测试正文。'})
  const source=await ok('POST','/artifacts/'+artifact.id+'/comments','memberD',{body:'复盘并发登记的公开问题。'})
  let release
  const gate=new Promise(resolve=>{release=resolve})
  const nodes=[]
  const calls=[]
  const quotaUsage=async()=> (await pool.query("SELECT count FROM desk_usage WHERE team_id='A' AND kind='daily-review'")).rows[0]?.count??0
  const offline=await makingApi(api,'memberB').run('/reviews/day',{},'pg-review-offline')
  assert.equal(offline.status,'failed')
  assert.equal(await quotaUsage(),0)
  try {
    for (const member of members) nodes.push(await fakeMakingNode(api,member,{
      calls,respond:async(task,input)=>{await gate;return reviewReply(task,input)}
    }))
    const attempts=await Promise.all(members.map(member=>
      req('POST','/reviews/day',member,{}, {'idempotency-key':'pg-review-'+member})))
    assert.deepEqual(attempts.map(r=>r.statusCode).sort(),[202,409],attempts.map(r=>r.body).join('\n'))
    assert.match(attempts.find(r=>r.statusCode===409).json().error,/复盘正在进行/)
    const idx=attempts.findIndex(r=>r.statusCode===202)
    const {operationId}=attempts[idx].json()
    assert.equal((await pool.query("SELECT id FROM desk_reviews WHERE team_id='A' AND status='running'")).rowCount,1)
    release()
    const leader=makingApi(api,members[idx])
    const done=await waitFor(async()=>{
      const state=await leader.call('GET','/operations/'+operationId)
      return state.status!=='running'&&state
    },'PostgreSQL 唯一获胜的复盘完成')
    assert.equal(done.status,'done',done.problem)
    const reviews=await pool.query("SELECT status,attempt FROM desk_reviews WHERE team_id='A' AND level='day'")
    assert.deepEqual(reviews.rows,[{status:'done',attempt:2}])
    assert.equal(await quotaUsage(),1,'IR-02：重试成功重新计次')
    for (let n=2;n<=4;n++) {
      await leader.call('POST','/artifacts/'+artifact.id+'/comments',{body:'额度检查样本 '+n})
      if (n===4) await leader.call('POST','/reviews/day',{},429,'pg-review-limit')
      else assert.equal((await leader.run('/reviews/day',{},'pg-review-charge-'+n)).status,'done')
    }
    assert.equal(await quotaUsage(),3)
    const processed=await pool.query("SELECT review_id FROM desk_text_processing WHERE team_id='A' AND source_id=$1",[source.id])
    assert.deepEqual(processed.rows,[{review_id:done.result.id}])
    assert.equal(calls.filter(({input})=>input.system.includes('issues:[{title,pointIds')).length,3)
  } finally {
    release()
    await Promise.all(nodes.map(node=>node.stop()))
  }

  const requests=['并发提交 PPT 模板','并发提交ＰＰＴ模板。']
  const entries=await Promise.all(members.map((member,i)=>ok('POST','/demands',member,{body:requests[i]},
    {'idempotency-key':'pg-demand-'+member})))
  assert.equal(entries[0].id,entries[1].id)
  const mentions=await Promise.all(requests.map(body=>upsertMissingDemand(pool,'A',body)))
  assert.deepEqual(mentions,[entries[0].id,entries[0].id])
  const result=await pool.query(`SELECT d.id,d.review_mentions,count(v.user_id)::int AS votes
    FROM desk_demands d LEFT JOIN desk_demand_votes v ON v.team_id=d.team_id AND v.demand_id=d.id
    WHERE d.team_id='A' AND d.norm_key='并发提交ppt模板' GROUP BY d.id,d.team_id`)
  assert.deepEqual(result.rows,[{id:entries[0].id,review_mentions:2,votes:1}])
  console.log('PASS PostgreSQL: 复盘只认领一次且只写一份处理记录；需求并发只存一条，复盘累计与成员 +1 分开')
}

async function checkFileRetentionLocks() {
  const api={app,teamId:'A',tokens:[{id:'memberA',token:'memberA'}]}
  const {upload}=makingApi(api,'memberA')
  const orphan=await upload('pg-orphan.txt',Buffer.from('临时文件'))
  const {rows:[stored]}=await pool.query("UPDATE desk_files SET created_at=now()-interval '8 days' WHERE id=$1 RETURNING object_key",[orphan.id])
  const held=Promise.withResolvers(), resume=Promise.withResolvers()
  const sweeperPool={
    query:(...args)=>pool.query(...args),
    async connect() {
      const tx=await pool.connect()
      return {release:()=>tx.release(),async query(sql,params) {
        const result=await tx.query(sql,params)
        if (sql.includes('FROM desk_files WHERE team_id=$1 AND id=$2 FOR UPDATE')&&params[1]===orphan.id) {
          held.resolve()
          await resume.promise
        }
        return result
      }}
    }
  }
  const cleanup=collectOrphanFiles(sweeperPool,'A',new Date())
  await Promise.race([held.promise,cleanup.then(()=>{throw new Error('清理没有取得预期文件行锁')})])
  const attempted='清理期间尝试引用'
  const attach=req('POST','/materials','memberA',fullCard('experience',{title:attempted,data:{attachments:[orphan]}}),
    {'idempotency-key':'pg-locked-orphan'})
  let early
  void attach.then(result=>{early=result})
  let lockError
  try {
    await waitFor(async()=>{
      if (early) assert.fail('引用在清理释放锁之前已结束 '+early.statusCode+' '+early.body)
      const {rows:[row]}=await pool.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type='Lock' "+
        "AND query LIKE 'SELECT%FROM desk_files%'")
      return row.n>0
    },'引用事务等待清理持有的文件锁',5000)
  } catch (error) {lockError=error}
  finally {resume.resolve()}
  const [end,rejected]=await Promise.all([cleanup,attach])
  if (lockError) throw lockError
  assert.equal(end.deleted,1)
  assert.equal(rejected.statusCode,403,rejected.body)
  assert.equal((await pool.query('SELECT 1 FROM desk_files WHERE id=$1',[orphan.id])).rowCount,0)
  assert.equal((await pool.query('SELECT 1 FROM desk_records WHERE team_id=$1 AND title=$2',['A',attempted])).rowCount,0)
  await assert.rejects(readFile(join(process.env.TEAM_LOCAL_FILES,stored.object_key)),{code:'ENOENT'})

  const items=[await upload('pg-a.txt',Buffer.from('甲')),await upload('pg-b.txt',Buffer.from('乙'))]
  await ok('POST','/materials','memberA',fullCard('experience',{title:'供并发测试共同引用',data:{attachments:items}}))
  const same=await Promise.all([items,items.toReversed()].map((attachments,i)=>ok('POST','/materials',i?'memberB':'memberA',
    fullCard('experience',{title:'相反次序 '+i,data:{attachments}}),{'idempotency-key':'pg-files-order-'+i})))
  for (const [index,item] of same.entries()) {
    const order=(index?items.toReversed():items).map(file=>file.id)
    assert.deepEqual(item.data.attachments.map(file=>file.id),order)
    const {rows:[saved]}=await pool.query("SELECT data->'attachments' AS attachments FROM desk_records WHERE team_id='A' AND id=$1",[item.id])
    assert.deepEqual(saved.attachments.map(file=>file.id),order)
  }
  console.log('PASS PostgreSQL: 引用等待清理行锁，禁止写入已删除附件；反序提交保持顺序并正常落库')
}
