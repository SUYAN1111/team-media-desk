import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { makeApp } from '../service/app.ts'
import { demoVerifier } from '../service/auth.ts'
import { bootstrapTeam } from '../service/bootstrap-team.ts'
import { tickCreation } from '../service/creation.ts'
import { embeddedPool, migrate } from '../service/db.ts'
import { copyPlan, fakeMakingNode, imagePlan, makingApi } from '../scripts/team-making-fixture.mjs'

test('IR-04 generation records cannot be written by an expired or replaced worker',async t=>{
  const folder=await mkdtemp(join(tmpdir(),'desk-generation-lease-'))
  const savedDirectory=process.env.TEAM_LOCAL_FILES
  process.env.TEAM_LOCAL_FILES=folder
  const pool=await embeddedPool()
  let app,node,expire
  try {
    await migrate(pool)
    await bootstrapTeam(pool,'demo','author','Demo','UTC')
    const auth=demoVerifier(['author'],'demo')
    // In this fixture the test starts the claim deterministically. Node requests
    // still go through the real model queue and runtime.
    const manualPool={...pool,async connect(){
      const tx=await pool.connect()
      return {...tx,query:(sql,args)=>sql.includes("UPDATE generation_queue SET status='running',lease=")?
        Promise.resolve({rows:[],rowCount:0}):tx.query(sql,args)}
    }}
    app=await makeApp(manualPool,auth.verify,{refreshHotspotsOnRead:false})
    const fixture={app,pool,tokens:auth.tokens}
    const {call,create}=makingApi(fixture,'author')
    const worker={actor:{teamId:'demo',id:'author'},model:{capabilities:{text:true,image:true}}}
    node=await fakeMakingNode(fixture,'author',{respond:async(task,input)=>{await expire?.(task,input)}})
    const tick=()=>tickCreation(pool,undefined,worker)
    for (const phase of ['text','image','redraw','enrich']) {
      for (const takeover of [false,true]) await t.test(phase+(takeover?' · replacement claim':' · expired only'),async()=>{
        let job, makingPath
        const withImages=phase==='image'||phase==='redraw'
        if (phase==='enrich') {
          const idea=await call('POST','/ideas',{title:'原始灵感',body:'成员原话保存。'})
          job=await call('POST','/records/'+idea.id+'/enrichment',{version:idea.version})
        } else {
          const created=await create(withImages?'post':'copy')
          makingPath='/makings/'+created.id
          const selected=await call('PUT',makingPath+'/materials',{version:created.version,materials:[]})
          const plan={format:withImages?'post':'copy',t5:copyPlan(withImages?{images:[{anchor:'开头',caption:'画面'}]}:{}),
            ...(withImages&&{t6:{images:[imagePlan()]}})}
          const prepared=await call('PATCH',makingPath+'/plan',{version:selected.version,plan})
          const ready=await call('POST',makingPath+'/confirm-plan',{version:prepared.version})
          job=await call('POST',makingPath+'/generate',{version:ready.version,allowImage:withImages})
          if (phase==='redraw') {
            await tick()
            const draft=await call('GET','/drafts/'+job.recordId)
            job=await call('POST','/generations/'+job.id+'/regenerate',{target:'image:0',version:draft.version})
          }
        }
        const record=async()=> (await pool.query('SELECT body,version,data FROM desk_records WHERE id=$1',[job.recordId])).rows[0]
        const draft=await record()
        const making=makingPath?await call('GET',makingPath):null
        const count=async()=> (await pool.query('SELECT count(*)::int AS n FROM desk_files')).rows[0].n
        const files=await count()
        let intercepted=0
        expire=async task=>{
          if ((task.kind==='image')!==withImages) return
          intercepted++
          await pool.query("UPDATE generation_queue SET lease_until=clock_timestamp()+($2 * interval '1 second'), "+
            "lease=CASE WHEN $2>0 THEN 'fixture-replacement-holder' ELSE lease END WHERE id=$1",[job.id,takeover?60:-1])
        }
        try {
          assert.equal(await tick(),true)
          assert.equal(intercepted,1)
          assert.deepEqual(await record(),draft)
          assert.equal(await count(),files)
          if (making) assert.equal((await call('GET',makingPath)).stage,making.stage)
          const {rows:[saved]}=await pool.query('SELECT status,result,lease FROM generation_queue WHERE id=$1',[job.id])
          assert.equal(saved.status,'running')
          if (takeover) assert.equal(saved.lease,'fixture-replacement-holder')
        } finally {
          expire=undefined
          await pool.query("UPDATE generation_queue SET status='cancelled',lease=NULL WHERE id=$1 AND status='running'",[job.id])
        }
      })
    }
  } finally {
    await node?.stop()
    await app?.close()
    await pool.end()
    if (savedDirectory===undefined) delete process.env.TEAM_LOCAL_FILES
    else process.env.TEAM_LOCAL_FILES=savedDirectory
    await rm(folder,{recursive:true,force:true,maxRetries:3})
  }
})
