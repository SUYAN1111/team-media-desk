import { claimMonitorBatch, dueMilestone, nextMilestone, reserveXReads, recordXLimit, withTelegramReadGate } from './monitoring.ts'
import { collector } from './accounts.ts'
import {
  officialMetrics,
  readXPosts,
  readTelegramPosts,
  telegramClient,
  channelPeer
} from './official-reads.ts'
import { transaction } from './jobs.ts'
import { httpError } from './jobs-feed.ts'

// Reconciliation can only inspect the configured team/channel and the candidate message.
export async function withTelegramReader(db, row, action, connect = telegramClient) {
  const read = await collector(db, row.team_id, 'telegram')
  const channel = read.config.channels.find((c) => c.id === row.target_id)
  if (!channel) throw httpError(403, '此频道未列入团队监测名单')
  return withTelegramReadGate(db,read.config,()=>connect(read.config, async (client, Api) =>
    action(client, await channelPeer(Api, channel), Number(row.receipt.ids[0]), Api)
  ))
}

async function defer(pool, rows, status, message, retryAt, revision) {
  if (!rows.length) return
  await pool.query(`UPDATE desk_monitor_schedule s SET status=$2,last_error=$3,retry_at=$4,
    revision=$5,lease=NULL,attempts=greatest(0,s.attempts-1) FROM jsonb_to_recordset($1::jsonb) p(id text,lease text)
    WHERE s.delivery_id=p.id AND s.lease=p.lease`,[JSON.stringify(rows.map(r=>({id:r.id,lease:r.lease}))),status,message,retryAt,revision])
}

async function saveBatch(pool, rows, read, results, detail, at, blocked?) {
  if(!rows.length) return
  const first=rows[0], fields=officialMetrics[first.platform]
  const byId=new Map(results.map(p=>[String(p.id),p]))
  await transaction(pool,async db=>{
    const {rows:[current]}=await db.query('SELECT revision FROM desk_collectors WHERE team_id=$1 AND platform=$2 FOR SHARE',
      [first.team_id,first.platform])
    if(current?.revision!==read.revision) return
    const {rows:valid}=await db.query(`SELECT s.delivery_id,s.lease,s.evergreen,s.focus,d.actual_at
      FROM desk_monitor_schedule s JOIN desk_deliveries d ON d.id=s.delivery_id
      WHERE s.delivery_id=ANY($1::text[]) AND d.status='sent'
        AND NOT EXISTS(SELECT 1 FROM desk_post_monitor m WHERE m.delivery_id=d.id AND NOT m.active)
      ORDER BY s.delivery_id FOR UPDATE OF d,s`,[rows.map(r=>r.id)])
    const leases=new Map(valid.map(s=>[s.delivery_id,s]))
    const points=[], updates=[], runs=[]
    const {rows:earlier}=await db.query(`SELECT o.delivery_id,o.metric,o.boundary FROM desk_observations o
      JOIN jsonb_to_recordset($1::jsonb) p(id text,boundary timestamptz) ON o.delivery_id=p.id AND o.boundary=p.boundary
      WHERE o.source=$2 AND o.value IS NOT NULL`,[JSON.stringify(rows.map(r=>({id:r.id,boundary:r.boundary}))),first.platform])
    const known=new Set(earlier.map(p=>JSON.stringify([p.delivery_id,+new Date(p.boundary),p.metric])))
    let hasReading=false, lastError=detail
    for(const row of rows) {
      const state:any=leases.get(row.id)
      if(!state || state.lease!==row.lease) continue
      const candidate:any=byId.get(row.post_id)
      const post=row.platform==='telegram'||candidate?.author_id===row.target_id ? candidate : null
      let published=state.actual_at
      if(!published && post && Number.isFinite(Date.parse(post.created_at))) {
        published=new Date(post.created_at)
        await db.query(`UPDATE desk_deliveries SET actual_at=$2,receipt=jsonb_set(receipt,'{sentAt}',to_jsonb($2::timestamptz)),
          time_retry_at=NULL,version=version+1 WHERE id=$1 AND actual_at IS NULL`,[row.id,published])
      }
      const observedAge=published ? (at.getTime()-new Date(published).getTime())/3600000 : null
      const h=state.actual_at || observedAge==null ? row.milestone_hours :
        dueMilestone(observedAge,2,state.focus,state.evergreen) ?? 2
      const when=published ? new Date(new Date(published).getTime()+h*3600000) : row.boundary
      // Confirmation time only schedules a lookup. It cannot establish a post's age.
      const expired=!state.evergreen && observedAge!==null && observedAge>=2184
      const canRecord=!expired && observedAge!==null && observedAge>=h
      let complete=canRecord
      let problem=detail || (!published ? '尚未取得平台发布时间' : !canRecord ? '等待实际发布时间对应的采样点' : null)
      if(canRecord) for(const metric of fields) {
        const raw=row.platform==='x'?post?.public_metrics?.[metric]:post?.[metric]
        const value=Number.isSafeInteger(raw) && raw>=0 ? raw : null
        if(value===null && !known.has(JSON.stringify([row.id,+when,metric]))) {
          complete=false
          problem=detail || (post?'平台没有返回此字段':'未取得此目标的原帖')
        } else if(value!==null) hasReading=true
        points.push({id:row.id,metric,boundary:when,h,value,detail:value===null?problem:null})
      }
      if(canRecord) runs.push({id:row.id,boundary:when,attempts:row.attempts,complete})
      if(problem) lastError=problem
      const advance=expired || complete || (blocked?.status!=='permission' && row.attempts>=4)
      const after=Math.max(h,observedAge??h)
      const next=advance ? nextMilestone(after,state.focus,state.evergreen) : h
      const nextAt=next==null?null:new Date(new Date(published??row.origin).getTime()+next*3600000)
      const status=next==null ? 'archived' : blocked?.status ?? (complete?'planned':'error')
      const retry=blocked ? blocked.retryAt : !advance && (canRecord || !published) ? new Date(+at+300000) : null
      updates.push({id:row.id, lease:row.lease, next, next_at:nextAt, last:advance?h:row.last_hours,
        status, retry, attempts:advance?0:row.attempts, error:problem})
    }
    await db.query(`INSERT INTO desk_observations(delivery_id,metric,boundary,observed_at,value,source,detail,collector_revision,milestone_hours)
      SELECT p.id,p.metric,p.boundary,$2,p.value,$3,p.detail,$4,p.h FROM jsonb_to_recordset($1::jsonb)
      AS p(id text,metric text,boundary timestamptz,h int,value bigint,detail text)
      ON CONFLICT(delivery_id,metric,boundary,source) DO UPDATE SET observed_at=excluded.observed_at,
      value=excluded.value,detail=excluded.detail,collector_revision=excluded.collector_revision,milestone_hours=excluded.milestone_hours
      WHERE desk_observations.value IS NULL`,[JSON.stringify(points),at,first.platform,read.revision])
    await db.query(`INSERT INTO desk_capture_runs(delivery_id,boundary,attempts,complete,next_attempt)
      SELECT p.id,p.boundary,p.attempts,p.complete,$2::timestamptz+interval '5 minutes'
      FROM jsonb_to_recordset($1::jsonb) AS p(id text,boundary timestamptz,attempts int,complete boolean)
      ON CONFLICT(delivery_id,boundary) DO UPDATE SET attempts=excluded.attempts,complete=excluded.complete,next_attempt=excluded.next_attempt`,
      [JSON.stringify(runs),at])
    await db.query(`UPDATE desk_monitor_schedule s SET milestone_hours=p.next,next_at=p.next_at,last_hours=p.last,
      status=p.status,retry_at=p.retry,attempts=p.attempts,last_error=p.error,revision=$2,lease=NULL
      FROM jsonb_to_recordset($1::jsonb) p(id text,lease text,next int,next_at timestamptz,last int,status text,retry timestamptz,attempts int,error text)
      WHERE s.delivery_id=p.id AND s.lease=p.lease`,[JSON.stringify(updates),read.revision])
    await db.query(`UPDATE desk_collectors SET checked_at=$3,last_success=CASE WHEN $4 THEN $3 ELSE last_success END,
      last_error=$5 WHERE team_id=$1 AND platform=$2 AND revision=$6`,
      [first.team_id,first.platform,at,hasReading,lastError,read.revision])
  })
}

export async function collectReadings(pool, {
  now=()=>new Date(), readX=readXPosts, connectTelegram=telegramClient, readTelegram=readTelegramPosts
}={}) {
  const rows=await claimMonitorBatch(pool,now())
  const groups=new Map<string,any[]>()
  for(const row of rows) {
    const key=JSON.stringify([row.team_id,row.platform,row.platform==='telegram'?row.target_id:null])
    if(!groups.has(key)) groups.set(key,[])
    groups.get(key).push(row)
  }
  for(const group of groups.values()) {
    const first=group[0]
    let read
    try {read=await collector(pool,first.team_id,first.platform)}
    catch(err) {
      await defer(pool,group,'permission',err.statusCode===503?err.message:'团队采集凭据无法解密',null,first.current_revision)
      continue
    }
    const channel=read.config.channels?.find(c=>c.id===first.target_id)
    const permissionTarget=first.platform==='telegram'?first.target_id:''
    const {rows:[denied]}=await pool.query(`SELECT reason FROM desk_monitor_denied WHERE team_id=$1 AND platform=$2
      AND revision=$3 AND target IN('',$4) LIMIT 1`,[first.team_id,first.platform,read.revision,permissionTarget])
    if(denied) {
      await defer(pool,group,'permission',denied.reason,null,read.revision)
      continue
    }
    if(first.platform==='telegram' && !channel) {
      await defer(pool,group,'permission','此频道未列入管理员选择的监测名单',null,read.revision)
      continue
    }
    for(let start=0;start<group.length;start+=100) {
      let batch=group.slice(start,start+100)
      let ids=[...new Set<string>(batch.map(r=>r.post_id).filter(id=>/^\d{1,20}$/.test(id)))]
      const at=now()
      let blocked, detail, posts=[]
      if(first.platform==='x' && ids.length) {
        const budget=await reserveXReads(pool,first.team_id,at,ids.length)
        if(budget.limitedUntil) {
          await defer(pool,batch,'rate_limited','X 正在等待平台冷却',budget.limitedUntil,read.revision)
          continue
        }
        if(budget.allowed<ids.length) {
          const waiting=new Set(ids.slice(budget.allowed))
          await defer(pool,batch.filter(r=>waiting.has(r.post_id)),'budget',
            budget.configured?'本月 X 自动采集预算已用完':'待管理员设置 X 月度采集预算',
            budget.reset ?? new Date(+at+3600000),read.revision)
          batch=batch.filter(r=>!waiting.has(r.post_id))
          ids=ids.slice(0,budget.allowed)
        }
      }
      if(!batch.length) continue
      try {
        if(ids.length) posts=first.platform==='x' ? await readX(read.config.bearer,ids) :
          await withTelegramReadGate(pool,read.config,()=>connectTelegram(read.config,(client,Api)=>readTelegram(client,Api,channel,ids)),now)
      } catch(error) {
        detail=error.statusCode?error.message:'平台读取失败，请检查连接或额度'
        if(error.deferred) {
          await defer(pool,batch,'rate_limited',detail,error.retryAt,read.revision)
          continue
        }
        if(error.rateLimited || error.statusCode===429) {
          const retryAt=new Date(+now()+Math.max(1,Number(error.retryAfter)||900)*1000)
          blocked={status:'rate_limited',retryAt}
          if(first.platform==='x') await recordXLimit(pool,first.team_id,retryAt)
        } else if(error.permission || error.statusCode===403) {
          blocked={status:'permission',retryAt:null}
          await pool.query(`INSERT INTO desk_monitor_denied(team_id,platform,revision,target,reason) VALUES($1,$2,$3,$4,$5)
            ON CONFLICT DO NOTHING`,[first.team_id,first.platform,read.revision,error.accountRevoked?'':permissionTarget,detail])
        }
      }
      await saveBatch(pool,batch,read,posts,detail,now(),blocked)
      if(blocked && start+100<group.length) {
        await defer(pool,group.slice(start+100),blocked.status,detail,blocked.retryAt,read.revision)
        break
      }
    }
  }
  return rows.length
}
