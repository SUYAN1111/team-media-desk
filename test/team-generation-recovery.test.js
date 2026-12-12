import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { test } from 'node:test'
import { makeApp } from '../service/app.ts'
import { demoVerifier } from '../service/auth.ts'
import { bootstrapTeam } from '../service/bootstrap-team.ts'
import { tickCreation } from '../service/creation.ts'
import { embeddedPool, migrate } from '../service/db.ts'
import { copyPlan, fakeMakingNode, imagePlan, makingApi, waitFor } from '../scripts/team-making-fixture.mjs'

for (const fault of ['second image rate limit','invalid article','offline','cancelled','version conflict']) {
  test('T5 generation recovery: '+fault,async()=>{
    const pool=await embeddedPool()
    const dir=await mkdtemp(join(tmpdir(),'desk-generation-'))
    const before=process.env.TEAM_LOCAL_FILES
    process.env.TEAM_LOCAL_FILES=dir
    let app,node
    try {
      await migrate(pool)
      await bootstrapTeam(pool,'demo','author','Demo','UTC')
      const auth=demoVerifier(['author'],'demo')
      app=await makeApp(pool,auth.verify,{refreshHotspotsOnRead:false})
      const fixture={app,pool,tokens:auth.tokens}
      const {call,create}=makingApi(fixture,'author')
      const images=[{anchor:'开头',caption:'第一图'},{anchor:'结尾',caption:'第二图'}]
      const withImages=fault==='second image rate limit'
      const format=withImages?'post':'copy'
      const created=await create(format)
      const path='/makings/'+created.id
      const selected=await call('PUT',path+'/materials',{version:created.version,materials:[]})
      const plan={format,t5:copyPlan(withImages?{images}:{}),...(withImages&&{
        t6:{images:[imagePlan(),imagePlan({scene:'结论图',prompt:'a chart',overlayText:[]})]}})}
      const prepared=await call('PATCH',path+'/plan',{version:selected.version,plan})
      const ready=await call('POST',path+'/confirm-plan',{version:prepared.version})
      let started=false, release, job, pictures=0
      const permission=new Promise(resolve=>{release=resolve})
      if (fault!=='offline') node=await fakeMakingNode(fixture,'author',{async respond(task,input,signal){
        if (task.kind==='image') {
          if (++pictures===2) throw Object.assign(Error('private-provider-detail'),{status:429})
          return
        }
        if (!input.system.includes('{text:"纯文本正文"}')) return
        started=true
        if (fault==='invalid article') return {invalid:'Private model result'}
        if (['cancelled','version conflict'].includes(fault)) await Promise.race([permission,pause(30000,null,{signal,ref:false})])
        return {text:'已生成的正文'}
      }})
      job=await call('POST',path+'/generate',{version:ready.version,allowImage:withImages})
      const draftPath='/drafts/'+job.recordId
      if (fault==='offline') {
        const actor={id:'author',teamId:'demo'}
        assert.equal(await tickCreation(pool,undefined,{actor,model:{capabilities:{text:true}}}),true)
      }
      if (['cancelled','version conflict'].includes(fault)) {
        await waitFor(()=>started,'正文调用开始')
        if (fault==='cancelled') await call('POST','/generations/'+job.id+'/cancel',{})
        else await call('PATCH',draftPath,{version:1,body:'成员写入的较新正文'})
        release()
      }
      const result=await waitFor(async()=>{
        const value=await call('GET','/generations/'+job.id)
        return ['done','failed','cancelled'].includes(value.status)&&value
      },'生成任务终态')
      const draft=await call('GET',draftPath)
      const making=await call('GET',path)
      const files=(await pool.query('SELECT id FROM desk_files')).rows
      assert.doesNotMatch(result.detail,/private-provider-detail|Private model result/)
      if (withImages) {
        assert.equal(making.stage,'editing')
        assert.equal(result.status,'done')
        assert.equal(draft.version,2)
        assert.equal(draft.body,'已生成的正文')
        const [first,second]=draft.data.production.assets
        assert.deepEqual([first.status,second.status],['ready','failed'])
        assert.match(second.error,/额度|频率/)
        assert.deepEqual(files,[{id:first.file.id}])
        assert.deepEqual(draft.data.attachments.map(file=>file.id),[first.file.id])
      } else {
        assert.equal(result.status,fault==='cancelled'?'cancelled':'failed')
        assert.equal(making.stage,'plan')
        assert.equal(making.planConfirmedVersion,making.planVersion)
        assert.equal(draft.version,fault==='version conflict'?2:1)
        assert.equal(draft.body,fault==='version conflict'?'成员写入的较新正文':'')
        assert.equal(draft.data.production,undefined)
        assert.deepEqual(files,[])
      }
    } finally {
      node?.stop()
      // Closing the node first lets a cancelled call release its own lease.
      await app?.close()
      await pool.end()
      if (before===undefined) delete process.env.TEAM_LOCAL_FILES
      else process.env.TEAM_LOCAL_FILES=before
      await rm(dir,{recursive:true,force:true})
    }
  })
}
