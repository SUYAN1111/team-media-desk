import { randomUUID } from 'node:crypto'
import { failure } from './auth.ts'
import { transaction } from './core.ts'
import { collectOrphanFiles } from './file-retention.ts'
import { hotBoardKeys } from './hotspot-boards.ts'
import { pruneDiscoveryCache } from './hotspot-search.ts'
import { transaction as inTransaction } from './jobs.ts'
import { trimTeamRetention } from './retention.ts'
import { teamClock } from './team-time.ts'
import { visibleAcquisition } from './source-acquisition.ts'

const base='/v1/teams/:teamId/daily'
const plans=['boards','retention','orphan-files']
const lease="clock_timestamp()+interval '10 minutes'"
const live="scope=$1 AND job=$2 AND day=$3 AND holder=$4 AND status='running' AND lease_until>clock_timestamp()"

async function acquire(tx,job) {
  const {rows:[saved]}=await tx.query(`INSERT INTO desk_daily_jobs(scope,job,day,status,holder,lease_until)
    VALUES($1,$2,$3,'running',$4,`+lease+`)
    ON CONFLICT(scope,job,day) DO UPDATE SET status='running',holder=excluded.holder,lease_until=excluded.lease_until,
      attempt=desk_daily_jobs.attempt+1,started_at=clock_timestamp(),finished_at=NULL,detail='{}'::jsonb
    WHERE desk_daily_jobs.status='failed' OR (desk_daily_jobs.status='running' AND desk_daily_jobs.lease_until<=clock_timestamp())
    RETURNING holder`,job.args)
  return saved?.holder===job.args[3]
}

async function requiredLease(db,args,lock=false) {
  const result=await db.query('SELECT 1 FROM desk_daily_jobs WHERE '+live+(lock?' FOR UPDATE':''),args)
  if (!result.rowCount) throw failure(409,'每日任务认领已更换')
}

function jobList(teamId,clock) {
  return plans.map(kind=>{
    const scope=kind==='boards'?'*':teamId
    const day=scope==='*'?clock.now.toISOString().slice(0,10):clock.today
    return {kind,scope,day,now:clock.now,args:[scope,kind,day,randomUUID()]}
  })
}

export function registerDailyJobs(app,pool,options) {
  const {clockOf=teamClock,refreshBoards,trim=trimTeamRetention,orphans=collectOrphanFiles}=options
  const active=new Set<Promise<void>>()
  async function execute(job) {
    const {args,kind,scope,now}=job
    const guard=tx=>requiredLease(tx,args,true)
    const renew=setInterval(()=>{
      void pool.query('UPDATE desk_daily_jobs SET lease_until='+lease+' WHERE '+live,args)
        .catch(()=>console.warn('每日任务租约更新失败',{job:kind,code:'DAILY_LEASE_WRITE_FAILED'}))
    },120000)
    renew.unref()
    let status='done',detail={}
    try {
      await requiredLease(pool,args)
      switch (kind) {
        case 'boards': {
          await inTransaction(pool,async tx=>{await guard(tx);await pruneDiscoveryCache(tx)})
          const acquisitions={}
          const results=await refreshBoards(hotBoardKeys,{force:false,guard,actor:job.actor,
            onAcquisition:(key,value)=>{acquisitions[key]=value}})
          const boards=Object.fromEntries(hotBoardKeys.map(key=>[key,results[key]??'failed']))
          const values=Object.values(boards)
          if (values.some(result=>result==='failed'||result==='busy')) status='failed'
          detail={boards,...(Object.keys(acquisitions).length && {acquisitions}),message:values.every(result=>result==='not-due')?'无需刷新':status==='failed'?'部分榜单暂未更新':'榜单已检查'}
          break
        }
        case 'retention':
          detail=await trim(pool,scope,now,{guard})
          break
        case 'orphan-files': {
          const result=await orphans(pool,scope,now,{guard})
          detail=result
          if (result.failed) status='failed'
          break
        }

      }
    } catch (error) {
      status='failed'
      detail={message:error?.statusCode===409?'每日任务认领已更换':'本次未完成，可在再次打开时重试'}
    } finally {clearInterval(renew)}
    await pool.query('UPDATE desk_daily_jobs SET status=$5,detail=$6::jsonb,finished_at=clock_timestamp() WHERE '+live,
      [...args,status,JSON.stringify(detail)])
  }

  app.post(base+'/run',async(req,reply)=>{
    const acquired=[]
    const accepted=await transaction(pool,req,true,async(tx,actor)=>{
      const jobs=jobList(actor.teamId,await clockOf(tx,actor.teamId))
      for (const job of jobs) if (await acquire(tx,job)) acquired.push({...job,actor})
      return acquired.map(({kind,day})=>({kind,day}))
    })
    for (const job of acquired) {
      const run=execute(job).catch(()=>console.warn('每日任务状态写入失败',{job:job.kind,code:'DAILY_STATUS_WRITE_FAILED'}))
      active.add(run)
      void run.finally(()=>active.delete(run))
    }
    return reply.code(202).send({accepted})
  })
  app.get(base+'/status',req=>transaction(pool,req,false,async(tx,actor)=>{
    if (actor.role!=='admin') throw failure(403,'只有管理员可以查看每日任务')
    const jobs=jobList(actor.teamId,await clockOf(tx,actor.teamId))
    const items=[]
    for (const {kind,scope,day} of jobs) {
      const {rows:[row]}=await tx.query(`SELECT status,attempt,detail,started_at AS "startedAt",finished_at AS "finishedAt",
        lease_until>clock_timestamp() AS fresh FROM desk_daily_jobs WHERE scope=$1 AND job=$2 AND day=$3`,[scope,kind,day])
      if (!row) items.push({kind,day,status:'pending',detail:{}})
      else {
        const {fresh,...view}=row
        if (!fresh&&view.status==='running') {
          view.status='failed'
          view.detail={message:'服务重启，在重新打开工作台时接管'}
        }
        if (view.detail.acquisitions) view.detail={...view.detail,acquisitions:Object.fromEntries(
          Object.entries(view.detail.acquisitions).map(([key,value])=>[key,visibleAcquisition(value,actor.teamId)]))}
        items.push({kind,day,...view})
      }
    }
    return {items}
  }))
  app.addHook('onClose',()=>Promise.allSettled([...active]))
}
