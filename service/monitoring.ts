import { createHash, randomUUID } from 'node:crypto'
import { checkMembership, failure } from './auth.ts'
import { transaction } from './jobs.ts'

const hour = 3600000
const normalHours = [2, 24, 72, 168, 336, 720, 1440, 2160]
const focusHours = [2, 6, 12, ...normalHours.slice(1)]
const age = (published, at) => (new Date(at).getTime() - new Date(published).getTime()) / hour
const boundary = (published, h) => h == null ? null : new Date(new Date(published).getTime() + h * hour)

export function nextMilestone(after, focus, evergreen) {
  return (focus ? focusHours : normalHours).find(h => h > after) ??
    (evergreen ? Math.max(2880, (Math.floor(after / 720) + 1) * 720) : null)
}

export function dueMilestone(elapsed, firstDue, focus, evergreen) {
  if(evergreen && elapsed>=2880) return Math.floor(elapsed/720)*720
  return (focus ? focusHours : normalHours).filter(h=>h>=firstDue && h<=elapsed).at(-1)
}

// After downtime take one current reading; never replay a series of past API calls.
export async function claimMonitorBatch(pool, at) {
  return transaction(pool, async db => {
    const {rows} = await db.query(`SELECT d.id,d.team_id,d.actual_at,coalesce(d.actual_at,d.confirmed_at) AS origin,
      c.platform,c.target_id,d.receipt->'ids'->>0 AS post_id,t.timezone,s.*,k.revision AS current_revision
      FROM desk_monitor_schedule s JOIN desk_deliveries d ON d.id=s.delivery_id
      JOIN desk_connections c ON c.id=d.connection_id JOIN teams t ON t.id=d.team_id
      LEFT JOIN desk_collectors k ON k.team_id=d.team_id AND k.platform=c.platform
      WHERE d.status='sent' AND s.next_at<=$1 AND s.status NOT IN('paused','archived')
        AND (s.status<>'permission' OR s.revision IS DISTINCT FROM k.revision)
        AND (s.retry_at IS NULL OR s.retry_at<=$1 OR (s.status='permission' AND s.revision IS DISTINCT FROM k.revision))
        AND NOT EXISTS(SELECT 1 FROM desk_post_monitor m WHERE m.delivery_id=d.id AND NOT m.active)
      ORDER BY (s.milestone_hours IN(24,168)) DESC, s.next_at,s.delivery_id
      LIMIT 300 FOR UPDATE OF s SKIP LOCKED`, [at])
    if (!rows.length) return []
    const claimed = [], updates = []
    for (const row of rows) {
      const elapsed = age(row.origin, at)
      const due = dueMilestone(elapsed,row.milestone_hours,row.focus,row.evergreen)
      // A 90-day checkpoint has a one-day grace period after which standard monitoring is over.
      if (!row.evergreen && elapsed >= 2184) {
        updates.push({id:row.id, status:'archived'})
        continue
      }
      const h = due ?? nextMilestone(Math.max(elapsed, row.last_hours), row.focus, row.evergreen)
      const when = boundary(row.origin, h)
      const runnable = due != null
      const lease = runnable ? randomUUID() : null
      const attempts = (h === row.milestone_hours ? row.attempts : 0) + Number(runnable)
      updates.push({id:row.id, h, next_at:when, attempts, lease, status:runnable ? 'collecting' : h ? 'planned' : 'archived'})
      if (runnable) claimed.push({...row, milestone_hours:h, boundary:when, lease, attempts})
    }
    await db.query(`UPDATE desk_monitor_schedule s SET milestone_hours=u.h,next_at=u.next_at,status=u.status,
      attempts=coalesce(u.attempts,0),lease=u.lease,retry_at=CASE WHEN u.lease IS NOT NULL THEN $2::timestamptz+interval '5 minutes' END
      FROM jsonb_to_recordset($1::jsonb) AS u(id text,h int,next_at timestamptz,attempts int,lease text,status text)
      WHERE s.delivery_id=u.id`,
      [JSON.stringify(updates),at])
    return claimed.sort((a,b) => Number([24,168].includes(b.milestone_hours)) - Number([24,168].includes(a.milestone_hours)))
  })
}

// units cost half a US cent each. Reserve before I/O, including uncertain responses:
// the service cannot know what the provider billed after a timeout or process crash.
export async function reserveXReads(pool, team, at, requested) {
  return transaction(pool, async db => {
    const {rows:[budget]} = await db.query('SELECT monthly_cents FROM desk_read_budget WHERE team_id=$1 FOR UPDATE',[team])
    if (!budget) return {allowed:0, configured:false}
    const {rows:[cooldown]}=await db.query('SELECT retry_at FROM desk_x_read_gate WHERE team_id=$1 AND retry_at>$2',[team,at])
    if(cooldown) return {allowed:0,configured:true,limitedUntil:cooldown.retry_at}
    const {rows:[clock]} = await db.query(`SELECT date_trunc('month',$2::timestamptz AT TIME ZONE timezone)::date::text AS month,
      (date_trunc('month',$2::timestamptz AT TIME ZONE timezone)+interval '1 month') AT TIME ZONE timezone AS reset
      FROM teams WHERE id=$1`,[team,at])
    const {rows:[used]} = await db.query('SELECT units FROM desk_read_usage WHERE team_id=$1 AND month=$2',[team,clock.month])
    const allowed = Math.min(requested, Math.max(0, budget.monthly_cents*2-(used?.units ?? 0)))
    if (allowed) await db.query(`INSERT INTO desk_read_usage(team_id,month,units) VALUES($1,$2,$3)
      ON CONFLICT(team_id,month) DO UPDATE SET units=desk_read_usage.units+excluded.units`,[team,clock.month,allowed])
    return {allowed, configured:true, reset:clock.reset}
  })
}

async function monitorBudget(db, team) {
  const {rows:[b]}=await db.query(`SELECT b.monthly_cents,u.units,date_trunc('month',now() AT TIME ZONE t.timezone)::date::text AS month
    FROM teams t LEFT JOIN desk_read_budget b ON b.team_id=t.id LEFT JOIN desk_read_usage u ON u.team_id=t.id
    AND u.month=date_trunc('month',now() AT TIME ZONE t.timezone)::date WHERE t.id=$1`,[team])
  const units=b.units ?? 0, cents=b.monthly_cents ?? 0
  return {configured:b.monthly_cents!=null, monthlyUsd:cents/100, usedUsd:units/200,
    remainingUsd:Math.max(0,cents*2-units)/200, unitUsd:0.005, month:b.month, units}
}

export async function reserveXSample(pool,team) {
  const budget=await reserveXReads(pool,team,new Date(),1)
  if(budget.limitedUntil) throw failure(429,'X 要求在 '+new Date(budget.limitedUntil).toISOString()+' 后再读取')
  if (!budget.allowed) throw failure(409,budget.configured?'本月 X 采集预算已用完':'请先由管理员在数据台设置 X 月度采集预算')
}

export async function recordXLimit(pool,team,until) {
  await pool.query(`INSERT INTO desk_x_read_gate(team_id,retry_at) VALUES($1,$2)
    ON CONFLICT(team_id) DO UPDATE SET retry_at=greatest(desk_x_read_gate.retry_at,excluded.retry_at)`,[team,until])
}

export async function readXSample(pool,team,read) {
  await reserveXSample(pool,team)
  try {return await read()}
  catch(error) {
    if(error.rateLimited || error.statusCode===429)
      await recordXLimit(pool,team,new Date(Date.now()+Math.max(1,Number(error.retryAfter)||900)*1000))
    throw error
  }
}

export async function withTelegramReadGate(pool,config,run,now=()=>new Date()) {
  const key=createHash('sha256').update(String(config.accountId || config.session)).digest('hex'), lease=randomUUID()
  const {rows}=await pool.query(`INSERT INTO desk_telegram_read_gate(account_key,until_at,lease)
    VALUES($1,$2::timestamptz+interval '5 minutes',$3) ON CONFLICT(account_key) DO UPDATE
    SET until_at=excluded.until_at,lease=excluded.lease WHERE desk_telegram_read_gate.until_at<=$2 RETURNING lease`,[key,now(),lease])
  if(!rows.length) {
    const {rows:[gate]}=await pool.query('SELECT until_at FROM desk_telegram_read_gate WHERE account_key=$1',[key])
    throw Object.assign(failure(429,'Telegram 账号正在采集或等待平台冷却'),{deferred:true,retryAt:gate?.until_at ?? now()})
  }
  let cooldown
  try {return await run()}
  catch(err) {
    if(err.rateLimited || err.statusCode===429) cooldown=new Date(+now()+Math.max(1,Number(err.retryAfter)||900)*1000)
    throw err
  } finally {
    if(cooldown) await pool.query(`UPDATE desk_telegram_read_gate SET until_at=CASE WHEN lease=$2 THEN $3
      ELSE greatest(until_at,$3) END,lease=NULL WHERE account_key=$1`,[key,lease,cooldown])
    else await pool.query('DELETE FROM desk_telegram_read_gate WHERE account_key=$1 AND lease=$2',[key,lease])
  }
}

export function registerMonitoring(app, pool) {
  const base='/v1/teams/:teamId/dashboard'
  const admin=req=>{if(req.actor.role!=='admin') throw failure(403,'只有管理员能调整监测设置')}
  app.get(base+'/monitor-budget', async req=>{admin(req); return monitorBudget(pool,req.actor.teamId)})
  app.put(base+'/monitor-budget', async req=>{
    admin(req)
    const amount=req.body?.monthlyUsd, cents=Math.round(amount*100)
    if(typeof amount!=='number'||!Number.isFinite(amount)||amount<0||amount>1000000||Math.abs(amount*100-cents)>0.0000001)
      throw failure(400,'请输入有效的月预算，最多两位小数')
    return transaction(pool,async db=>{
      await checkMembership(db, req.actor, true)
      await db.query(`INSERT INTO desk_read_budget(team_id,monthly_cents) VALUES($1,$2)
        ON CONFLICT(team_id) DO UPDATE SET monthly_cents=excluded.monthly_cents`,[req.actor.teamId,cents])
      await db.query(`UPDATE desk_monitor_schedule s SET retry_at=NULL,status='planned',last_error=NULL
        FROM desk_deliveries d WHERE s.delivery_id=d.id AND d.team_id=$1 AND s.status='budget'`,[req.actor.teamId])
      return monitorBudget(db,req.actor.teamId)
    })
  })
  app.put(base+'/posts/:id/monitor-policy',async req=>{
    admin(req)
    const changes=req.body || {}, keys=Object.keys(changes)
    if(!keys.length || !keys.every(k=>['focus','evergreen','paused'].includes(k) && typeof changes[k]==='boolean'))
      throw failure(400,'无效的帖子监测设置')
    return transaction(pool,async db=>{
      await checkMembership(db, req.actor, true)
      await db.query('SELECT id FROM desk_deliveries WHERE team_id=$1 AND id=$2 FOR UPDATE',[req.actor.teamId,req.params.id])
      const {rows:[s]}=await db.query(`SELECT s.*,d.actual_at,m.active,m.redacted FROM desk_monitor_schedule s
        JOIN desk_deliveries d ON d.id=s.delivery_id LEFT JOIN desk_post_monitor m ON m.delivery_id=d.id
        WHERE d.team_id=$1 AND s.delivery_id=$2 AND d.status='sent' AND d.actual_at IS NOT NULL FOR UPDATE OF s`,[req.actor.teamId,req.params.id])
      if(!s) throw failure(404,'找不到此团队的已发布帖子')
      if(s.redacted) throw failure(409,'此帖的官方数据已被清理或正在清理')
      if(changes.paused!==undefined) {
        const {rows:[listed]}=await db.query(`INSERT INTO desk_post_monitor(delivery_id,active) VALUES($1,$2)
          ON CONFLICT(delivery_id) DO UPDATE SET active=excluded.active WHERE NOT desk_post_monitor.redacted
          RETURNING active`,[s.delivery_id,!changes.paused])
        if(!listed) throw failure(409,'此帖的官方数据已被清理或正在清理')
      }
      const focus=changes.focus??s.focus, evergreen=changes.evergreen??s.evergreen
      const wasPaused=s.active===false || s.status==='paused'
      const paused=changes.paused??wasPaused
      if(focus===s.focus && evergreen===s.evergreen && paused===wasPaused && (!wasPaused || s.status==='paused')) return s
      const elapsed=age(s.actual_at,new Date())
      const pending=!wasPaused && s.next_at && +new Date(s.next_at)<=Date.now() &&
        (evergreen || elapsed<2184) ? dueMilestone(elapsed,s.milestone_hours,focus,evergreen) : null
      const h=pending ?? nextMilestone(Math.max(elapsed,s.last_hours),focus,evergreen)
      const {rows:[updated]}=await db.query(`UPDATE desk_monitor_schedule SET focus=$2,evergreen=$3,status=$4,
        next_at=$5,milestone_hours=$6,retry_at=NULL,lease=NULL,attempts=0,last_error=NULL WHERE delivery_id=$1 RETURNING *`,
        [s.delivery_id,focus,evergreen,paused?'paused':h?'planned':'archived',paused?null:boundary(s.actual_at,h),paused?null:h])
      return updated
    })
  })
}
