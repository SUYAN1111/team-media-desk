import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startDemo } from '../service/demo.ts'
import { collectOrphanFiles, fileReferenced } from '../service/file-retention.ts'
import { deleteFileObject } from '../service/files.ts'
import { trimTeamRetention } from '../service/retention.ts'
import { makingApi } from './team-making-fixture.mjs'
import { fullCard } from './material-fixtures.mjs'

const directory=await mkdtemp(join(tmpdir(),'desk-retention-'))
let demo
try {
  demo=await startDemo(directory,0,{pollHotspots:false})
  const {pool}=demo
  const {call,upload}=makingApi(demo,'测试成员乙')
  const now=new Date()
  const after=days=>new Date(now.getTime()+days*86400000)
  const oldFiles=async (ids,days=-8)=>pool.query('UPDATE desk_files SET created_at=$1 WHERE team_id=$2 AND id=ANY($3::text[])',
    [after(days),'demo',ids])
  const keyOf=async id=>(await pool.query('SELECT object_key FROM desk_files WHERE team_id=$1 AND id=$2',['demo',id])).rows[0]?.object_key
  const bytePath=key=>join(directory,'files',key)
  const getKeys=async ids=>await Promise.all(ids.map(keyOf))
  const files=[]
  for (const label of ['引用','历史','队列','孤儿','近期'])
    files.push(await upload(label+'.txt',Buffer.from('object-'+label)))
  const [materialFile,frozenFile,queuedFile,orphanFile,recentFile]=files
  const own=await call('POST','/materials',fullCard('experience',{title:'引用附件的素材',data:{attachments:[materialFile]}}))
  const old=await call('POST','/artifacts',{title:'只在发布历史引用',body:'成品'})
  await pool.query(`UPDATE desk_versions SET snapshot=jsonb_set(snapshot,'{data,attachments}',$3::jsonb)
    WHERE team_id='demo' AND id=$1 AND version=$2`,[old.id,old.version,JSON.stringify([frozenFile])])
  await pool.query(`INSERT INTO generation_queue(id,team_id,owner_id,record_id,record_version,kind,options,result)
    VALUES('orphan-queue','demo','测试成员乙',$1,$2,'generate',$3::jsonb,$4::jsonb)`,
  [old.id,old.version,JSON.stringify({reference:{items:[queuedFile.id]}}),JSON.stringify({progress:'queued'})])
  await oldFiles(files.slice(0,4).map(row=>row.id))
  const originalKeys=await getKeys(files.map(row=>row.id))
  assert.deepEqual(await Promise.all(files.map(file=>fileReferenced(pool,'demo',file.id))),[true,true,true,false,false])
  assert.deepEqual(await collectOrphanFiles(pool,'demo',now),{deleted:1,skipped:0,failed:0,remaining:0})
  assert.equal(await keyOf(orphanFile.id),undefined)
  await assert.rejects(readFile(bytePath(originalKeys[3])),{code:'ENOENT'})
  for (const index of [0,1,2,4]) assert.ok((await readFile(bytePath(originalKeys[index]))).length>0)
  assert.equal((await call('GET','/materials/'+own.id)).data.attachments[0].id,materialFile.id)

  const crash=await upload('继续删除.txt',Buffer.from('test'))
  const crashKey=await keyOf(crash.id)
  await pool.query("UPDATE desk_files SET state='deleting' WHERE id=$1",[crash.id])
  await deleteFileObject(crashKey)
  let repeats=0
  const resumed=await collectOrphanFiles(pool,'demo',after(1),{remove:async key=>{
    assert.equal(key,crashKey)
    repeats++
    await deleteFileObject(key)
  }})
  assert.equal(resumed.deleted,1)
  assert.equal(repeats,1)
  assert.equal(await keyOf(crash.id),undefined)

  const mockObjects=async (prefix,n)=>{
    const keys=Array.from({length:n},(_,i)=>prefix+'-'+String(i+1).padStart(3,'0'))
    await mkdir(join(directory,'files'),{recursive:true})
    await pool.query(`INSERT INTO desk_files(id,team_id,owner_id,name,mime,size,object_key,state,created_at)
      SELECT id,'demo','测试成员乙',id||'.txt','text/plain',1,id,'ready',$2 FROM unnest($1::text[]) id`,
    [keys,after(-20)])
    for (let i=0;i<keys.length;i+=20) await Promise.all(keys.slice(i,i+20).map(key=>writeFile(bytePath(key),'x')))
    return keys
  }
  const oldReferenced=await mockObjects('older-referenced',200)
  await pool.query("UPDATE desk_records SET data=jsonb_set(data,'{legacyEvidence}',$2::jsonb) WHERE team_id='demo' AND id=$1",
    [own.id,JSON.stringify({attachments:oldReferenced})])
  await mockObjects('limit-object',205)
  assert.deepEqual(await collectOrphanFiles(pool,'demo',now),{deleted:200,skipped:0,failed:0,remaining:5})
  assert.equal((await pool.query("SELECT id FROM desk_files WHERE id LIKE 'older-referenced-%'")).rowCount,200)
  assert.equal((await pool.query("SELECT id FROM desk_files WHERE id LIKE 'limit-object-%'")).rowCount,5)
  assert.deepEqual(await collectOrphanFiles(pool,'demo',after(1)),{deleted:5,skipped:0,failed:0,remaining:0})
  await assert.rejects(readFile(bytePath('limit-object-205')),{code:'ENOENT'})
  assert.equal((await readFile(bytePath(oldReferenced.at(-1)),'utf8')),'x')

  const [draft,recent,linked]=await Promise.all(['旧候选','新草稿','被引用的旧草稿'].map(title=>
    call('POST','/materials/drafts',fullCard('experience',{title}))))
  const marker='RETENTION_91_DAY_INPUT_OUTPUT_FIXTURE'
  const date=after(-91).toISOString()
  const recentDate=after(-89).toISOString()
  await pool.query("UPDATE desk_records SET modified_at=$2 WHERE id=ANY($1::text[])",[[draft.id,linked.id],after(-31)])
  await pool.query("UPDATE desk_records SET modified_at=$2 WHERE id=$1",[recent.id,after(-29)])
  await pool.query("UPDATE desk_records SET body=$2,data=jsonb_set(data,'{legacyRelated}',to_jsonb($3::text)) WHERE id=$1",
    [own.id,marker,linked.id])
  const evidence=[{id:'E1',source:{kind:'idea',id:old.id,field:'body'},chars:marker.length}]
  await pool.query(`INSERT INTO desk_ai_runs(team_id,id,card_id,card_version,code_revision,params,actor_id,model_label,
    evidence,input,output,created_at,status)
    VALUES('demo','retention-old','T2',1,1,'{}','测试成员乙','替身',$1::jsonb,$2::jsonb,$2::jsonb,$3,'ok'),
      ('demo','retention-recent','T2',1,1,'{}','测试成员乙','替身',$1::jsonb,'{"kept":"recent"}','{"kept":"recent"}',$4,'ok')`,
  [JSON.stringify(evidence),JSON.stringify({text:marker}),date,recentDate])
  await pool.query(`INSERT INTO desk_operations(team_id,id,owner_id,kind,request_key,status,lease_until,deadline,result,created_at)
    VALUES('demo','retention-op','测试成员乙','run','old-request','done',$1,$1,$2::jsonb,$1)`,[date,JSON.stringify({text:marker})])
  await pool.query("INSERT INTO desk_requests(team_id,user_id,key,fingerprint,response) VALUES('demo','测试成员乙','old-request','fixture',$1::jsonb)",
    [JSON.stringify({operationId:'retention-op',unexpected:marker})])
  await pool.query(`INSERT INTO desk_candidate_facts(team_id,draft_id,run_id,card_version,kind,owner_id,created_at)
    VALUES('demo',$1,'retention-old',1,'experience','测试成员乙',$2)`,[draft.id,date])

  const logs=[]
  const originalConsole=console.warn
  let result
  console.warn=(...args)=>logs.push(args)
  try {result=await trimTeamRetention(pool,'demo',now)}
  finally {console.warn=originalConsole}
  assert.deepEqual(result,{runs:1,operations:1,replays:1,drafts:1,referenced:1})
  const {rows:audits}=await pool.query('SELECT input,output,model_label,evidence,trimmed_at FROM desk_ai_runs ORDER BY id')
  assert.deepEqual([audits[0].input,audits[0].output,audits[0].model_label,audits[0].evidence],[null,null,'替身',evidence])
  assert.ok(audits[0].trimmed_at)
  assert.deepEqual(audits[1].input,{kept:'recent'})
  const receipt=(await pool.query("SELECT response FROM desk_requests WHERE key='old-request'")).rows[0].response
  assert.deepEqual(receipt,{operationId:'retention-op'})
  const receiptStatus=await call('GET','/operations/retention-op')
  assert.deepEqual(receiptStatus,{status:'done',result:null,problem:''})
  assert.ok(!JSON.stringify({audits,receipt,receiptStatus,logs}).includes(marker))
  assert.equal((await call('GET','/materials/'+own.id)).body,marker)
  await call('GET','/materials/'+draft.id,undefined,404)
  assert.equal((await pool.query('SELECT id FROM desk_versions WHERE team_id=$1 AND id=$2',['demo',draft.id])).rowCount,0)
  assert.equal((await call('GET','/materials/'+recent.id)).title,'新草稿')
  assert.equal((await call('GET','/materials/'+linked.id)).title,'被引用的旧草稿')
  const {rows:[fact]}=await pool.query('SELECT run_id,published_at FROM desk_candidate_facts WHERE draft_id=$1',[draft.id])
  assert.deepEqual(fact,{run_id:'retention-old',published_at:null})
  const teamDay=date=>new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'}).format(new Date(date))
  const metrics=await call('GET','/metrics?ids=cardVersions,candidateAdoption&from='+teamDay(date)+'&to='+teamDay(date))
  assert.deepEqual(metrics.items.map(item=>item.value),[[{cardId:'T2',cardVersion:1,codeRevision:1,runs:1,successRate:1,
    signal:{adoption:0}}],0])
  assert.deepEqual(await trimTeamRetention(pool,'demo',now),{runs:0,operations:0,replays:0,drafts:0,referenced:1})
  console.log('数据保留：附件真实删除、保护当前与历史引用、过期重接、205 个分批、被引用项不占名额、审计裁剪和草稿事实通过')
} finally {
  await demo?.stop()
  await rm(directory,{recursive:true,force:true,maxRetries:3})
}
