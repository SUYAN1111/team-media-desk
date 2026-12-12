import { randomUUID } from 'node:crypto'
import { limits } from '../src/capability-rules.js'
import { failure } from './auth.ts'
import { transaction } from './core.ts'
import { transaction as inTransaction } from './jobs.ts'
import { teamClock } from './team-time.ts'
import { consume, refund } from './usage.ts'
import { visibleAcquisition } from './source-acquisition.ts'

const endpoint='/v1/teams/:teamId/hotspots/boards/:key/refresh'
const messages={
  fetched:'已刷新',
  busy:'正在被别人刷新，未计次数',
  'not-due':'当前无需刷新，未计次数',
  failed:'刷新失败，未计次数',
  unknown:'上次刷新结果未知，已保留该次额度'
}

async function settle(pool,args,kind,key) {
  return inTransaction(pool,async tx=>{
    const {rows:[row]}=await tx.query(
      "SELECT response,(response->>'expiresAt')::timestamptz>clock_timestamp() AS waiting "+
      "FROM desk_requests WHERE team_id=$1 AND user_id=$2 AND key=$3 FOR UPDATE",args)
    const claim=row?.response
    if (!claim) throw failure(409,'本次刷新登记已变化')
    if (!claim.holder) return claim
    if (!claim.outcome && row.waiting) throw failure(503,'这次刷新仍在执行，请稍后重试')
    const status=claim.outcome??'unknown'
    if (status!=='fetched' && status!=='unknown') await refund(tx,args[0],args[1],kind,claim.today)
    const response={key,status,message:messages[status],
      ...(claim.acquisition && {acquisition:visibleAcquisition(claim.acquisition,args[0])})}
    await tx.query('UPDATE desk_requests SET response=$4::jsonb WHERE team_id=$1 AND user_id=$2 AND key=$3',
      [...args,JSON.stringify(response)])
    return response
  })
}

export function registerBoardRefresh(app,pool,boards,keys) {
  app.post(endpoint,async req=>{
    const key=req.params.key
    if (!keys.includes(key)) throw failure(404,'未知热点榜单')
    if (!req.headers['idempotency-key']) throw failure(422,'缺少本次刷新标识')
    const holder=randomUUID(), kind='board-refresh:'+key
    const claim=await transaction(pool,req,true,async(tx,actor)=>{
      const {today}=await teamClock(tx,actor.teamId)
      if (!await consume(tx,actor.teamId,actor.id,kind,today,limits.boardRefreshPerMemberDaily))
        throw failure(429,'今天对这个榜单的刷新次数已用完')
      const {rows:[time]}=await tx.query("SELECT clock_timestamp()+interval '2 minutes' AS expires")
      return {holder,today,expiresAt:time.expires}
    })
    const args=[req.actor.teamId,req.actor.id,req.headers['idempotency-key']]
    if (claim.holder===holder) {
      const recordOutcome=(tx,status,acquisition)=>tx.query(
        'UPDATE desk_requests SET response=response || $5::jsonb '+
        "WHERE team_id=$1 AND user_id=$2 AND key=$3 AND response->>'holder'=$4 AND response->>'outcome' IS NULL",
        [...args,holder,JSON.stringify({outcome:status,...(acquisition&&{acquisition})})])
      await boards.refresh([key],{force:true,recordOutcome,actor:req.actor})
    }
    return settle(pool,args,kind,key)
  })
}
