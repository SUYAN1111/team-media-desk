import { statfs } from 'node:fs/promises'
import { databaseLimitBytes } from '../src/capability-rules.js'
import { transaction } from './jobs.ts'
import { officialMetrics as fields } from './official-reads.ts'
import { checkMembership, failure } from './auth.ts'
import { checkpointCoverage, measuredMetrics } from './dashboard-readings.ts'
import { observationSeries } from './jobs-metrics.ts'

const base = '/v1/teams/:teamId/dashboard'
const date = (s) => {
  if (!s) return null
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s) || !Number.isFinite(Date.parse(s)) ||
      new Date(s).toISOString().slice(0,10)!==s) throw failure(400,'无效日期')
  return s
}
function options(req) {
  const q=req.query
  if (q.platform && !Object.hasOwn(fields,q.platform)) throw failure(400,'无效平台')
  if (q.media && !['text','image','album','video'].includes(q.media)) throw failure(400,'无效内容类型')
  const from=date(q.from),to=date(q.to),publishedFrom=date(q.publishedFrom),publishedTo=date(q.publishedTo)
  if (!from || !to || from>to || (publishedFrom && publishedTo && publishedFrom>publishedTo))
    throw failure(400,'请提供有效的起止日期')
  if (Date.parse(to)-Date.parse(from)>366*5*86400000) throw failure(400,'一次最多查看五年')
  return {team:req.actor.teamId,owner:q.owner==='me'?req.actor.id:q.owner||'',platform:q.platform||'',target:q.target||'',
    media:q.media||'',from,to,publishedFrom,publishedTo}
}
export function needsCapacityReview(monitored, volumeRatio) {
  return monitored >= 15000 || (volumeRatio != null && volumeRatio >= 0.7)
}
export async function databaseSizeBytes(db) {
  return Number((await db.query('SELECT pg_database_size(current_database())::float8 AS bytes')).rows[0].bytes)
}
export function registerDashboard(app,pool) {
  app.get(base+'/capacity',async req=>{
    if(req.actor.role!=='admin') throw failure(403,'需要管理员权限')
    const {rows:[r]}=await pool.query(`SELECT count(*)::int AS monitored FROM desk_dashboard_posts p
      LEFT JOIN desk_monitor_schedule s ON s.delivery_id=p.id
      WHERE team_id=$1 AND coalesce(s.status,'planned') NOT IN('paused','archived')
      AND NOT EXISTS(SELECT 1 FROM desk_post_monitor m WHERE m.delivery_id=p.id AND NOT m.active)`,[req.actor.teamId])
    const databaseBytes=await databaseSizeBytes(pool)
    let volumeRatio=null
    if(process.env.TEAM_DATABASE_VOLUME) {
      const v=await statfs(process.env.TEAM_DATABASE_VOLUME)
      if(v.blocks>0) volumeRatio=(v.blocks-v.bavail)/v.blocks
    }
    return {...r,databaseBytes,databaseLimitBytes:databaseLimitBytes(),volumeRatio,review:needsCapacityReview(r.monitored,volumeRatio)}
  })
  app.put(base+'/posts/:id/monitor',async req=>{
    if(req.actor.role!=='admin')throw failure(403,'只有管理员能管理监测名单')
    const {active,erase}=req.body||{}
    if(typeof active!=='boolean'||(erase!==undefined&&erase!==true)||(erase&&active))throw failure(400,'无效监测设置')
    return transaction(pool,async db=>{
      await checkMembership(db, req.actor, true)
      const {rows:[post]}=await db.query('SELECT id FROM desk_deliveries WHERE team_id=$1 AND id=$2 AND status=\'sent\' AND actual_at IS NOT NULL FOR UPDATE',[req.actor.teamId,req.params.id])
      if(!post)throw failure(404,'找不到这条已成功投递的帖子')
      const {rows:[m]}=await db.query(`INSERT INTO desk_post_monitor(delivery_id,active,redacted,cleanup_pending)
        VALUES($1,$2,$3,$3) ON CONFLICT(delivery_id) DO UPDATE SET active=excluded.active,redacted=excluded.redacted,
        cleanup_pending=excluded.redacted WHERE NOT desk_post_monitor.redacted RETURNING active,redacted`,[post.id,active,!!erase])
      if(!m) throw failure(409,'此帖的官方数据已被清理或正在清理')
      if(active) await db.query(`UPDATE desk_monitor_schedule s SET milestone_hours=n.h,
        next_at=d.actual_at+n.h*interval '1 hour',status=CASE WHEN n.h IS NULL THEN 'archived' ELSE 'planned' END,
        retry_at=NULL,lease=NULL,attempts=0,last_error=NULL FROM desk_deliveries d JOIN desk_monitor_schedule old ON old.delivery_id=d.id
        CROSS JOIN LATERAL (SELECT desk_next_milestone(greatest(old.last_hours,extract(epoch FROM now()-d.actual_at)/3600),
          old.focus,old.evergreen) AS h) n WHERE d.id=$1 AND s.delivery_id=d.id AND s.status='paused'`,[post.id])
      return m
    })
  })
  app.get(base+'/targets', async req => {
    const {rows}=await pool.query(`SELECT DISTINCT ON(platform,target_id) platform,target_id AS target,label FROM desk_connections
      WHERE team_id=$1 ORDER BY platform,target_id,label`,[req.actor.teamId])
    return {items:rows}
  })
  app.get(base, async req => {
    const {team,owner,platform,target,media,from,to}=options(req)
    const unit=req.query.unit==='month'?'month':req.query.unit==='year'?'year':'day'
    const {rows}=await pool.query(`SELECT day::text,metric,sum(value)::float8 AS value,sum(change)::float8 AS change,
      sum(known)::int AS known,sum(expected)::int AS expected,sum(changed_count)::int AS comparisons,max(observed_at) AS "observedAt"
      FROM desk_dashboard_period
      WHERE team_id=$1 AND unit=$2 AND day BETWEEN $3::date AND $4::date AND ($5='' OR owner_id=$5)
      AND (platform='' OR (($6='' OR platform=$6) AND ($7='' OR target=$7) AND ($8='' OR media=$8)))
      GROUP BY day,metric ORDER BY day,metric`,[team,unit,from,to,owner,platform,target,media])
    const {rows:[state]}=await pool.query(`SELECT t.timezone,to_char(s.started_at AT TIME ZONE t.timezone,'YYYY-MM-DD') AS "startedDay",
      s.started_at AS "startedAt", EXISTS(SELECT 1 FROM desk_dashboard_dirty q WHERE q.team_id=t.id AND q.day BETWEEN $2 AND $3) AS pending
      FROM teams t CROSS JOIN desk_dashboard_state s WHERE t.id=$1`,[team,from,to])
    const {rows:origins}=await pool.query(`SELECT a.origin,count(*)::int AS count FROM desk_activity a JOIN teams t ON t.id=a.team_id
      WHERE a.team_id=$1 AND a.metric='ideas' AND ($2='' OR a.owner_id=$2)
      AND a.happened_at>=($3::date::timestamp AT TIME ZONE t.timezone)
      AND a.happened_at<(($4::date+1)::timestamp AT TIME ZONE t.timezone) GROUP BY a.origin`,[team,owner,from,to])
    const basis=req.query.readings
    if (basis==='period'||basis==='trend') {
      const {rows:[retention]}=await pool.query(`SELECT
        (date_trunc('month',now() AT TIME ZONE timezone)-interval '24 months')::date::text AS "onlineFrom"
        FROM teams WHERE id=$1`,[team])
      if (to>=retention.onlineFrom) {
        const filters={team,owner,platform,target,media,from,to}
        const measured=await measuredMetrics(pool,filters,unit,basis==='period')
        const coverage=basis==='period'?await checkpointCoverage(pool,filters):[]
        const archived=from<retention.onlineFrom
        return {items:[...rows.filter(r=>!r.metric.includes('.') || (basis==='trend' && r.day<retention.onlineFrom)),
          ...measured.filter(r=>basis==='period'||r.day>=retention.onlineFrom)],
          ...state,origins,coverage,archived,onlineFrom:retention.onlineFrom}
      }
      return {items:rows,...state,origins,archived:true,onlineFrom:retention.onlineFrom}
    }
    return {items:rows,...state,origins}
  })
  app.get(base+'/posts',async req => {
    const {team,owner,platform,target,media,from,to,publishedFrom,publishedTo}=options(req)
    const q=req.query, metric=String(q.metric||'x.impression_count'), [provider,field]=metric.split('.')
    if (!Object.hasOwn(fields,provider) || !fields[provider].includes(field) || metric!==provider+'.'+field) throw failure(400,'无效的官方指标')
    const minimum=q.minValue===undefined||q.minValue===''?null:Number(q.minValue)
    if (minimum!==null && !Number.isSafeInteger(minimum)) throw failure(400,'数值下限必须是整数')
    const page=Math.max(0,Math.min(100000,Math.trunc(Number(q.page)||0)))
    const {rows}=await pool.query(`WITH limits AS (
      SELECT timezone,($3::date::timestamp AT TIME ZONE timezone) AS since,(($4::date+1)::timestamp AT TIME ZONE timezone) AS until
      FROM teams WHERE id=$1
    ), chosen AS (
      SELECT p.*,l.timezone,l.since,l.until,coalesce(m.active,true) AS monitored,
        s.status,s.next_at,s.retry_at,s.focus,s.evergreen,s.last_error,s.milestone_hours
      FROM desk_dashboard_posts p CROSS JOIN limits l LEFT JOIN desk_post_monitor m ON m.delivery_id=p.id
      LEFT JOIN desk_monitor_schedule s ON s.delivery_id=p.id
      WHERE p.team_id=$1 AND p.platform=$2 AND NOT coalesce(m.redacted,false) AND ($5='' OR p.owner_id=$5) AND ($6='' OR p.platform=$6)
      AND ($7='' OR p.target=$7) AND ($8='' OR p.media=$8) AND ($9='' OR p.artifact_id=$9)
      AND ($10='' OR p.id=$10 OR EXISTS(SELECT 1 FROM jsonb_array_elements_text(p.receipt->'ids') i WHERE i=$10))
      AND ($11::date IS NULL OR p.actual_at>=($11::date::timestamp AT TIME ZONE l.timezone))
      AND ($12::date IS NULL OR p.actual_at<(($12::date+1)::timestamp AT TIME ZONE l.timezone))
      AND p.actual_at<l.until
    ), scored AS (
      SELECT p.id,p.owner_id AS "ownerId",p.platform,p.target,p.label,p.media,p.artifact_id AS "artifactId",
       p.artifact_version AS version,p.monitored,p.title,p.actual_at AS "publishedAt",p.receipt,
       (p.actual_at AT TIME ZONE p.timezone)::date::text AS day,
       latest.value::float8 AS total,latest.observed_at AS "observedAt",attempt.detail,
       CASE WHEN $17 OR deltas.milestones THEN deltas.measured ELSE deltas.change END AS change,
       deltas.reads,CASE WHEN $17 OR deltas.milestones THEN greatest(0,deltas.reads-1) ELSE deltas.comparisons END AS comparisons,
       deltas.attempts AS expected,attempt.observed_at AS "attemptedAt",p.status,p.next_at AS "nextAt",
       p.retry_at AS "retryAt",p.focus,p.evergreen,p.milestone_hours AS "milestoneHours",p.last_error AS "lastError"
      FROM chosen p
      LEFT JOIN LATERAL (
        (SELECT b.value,b.observed_at FROM desk_observations b WHERE b.delivery_id=p.id AND b.metric=$13
          AND b.source=p.platform AND b.value IS NOT NULL AND b.observed_at<p.until ORDER BY b.observed_at DESC LIMIT 1)
        UNION ALL (SELECT c.value,c.observed_at FROM desk_observation_baseline c WHERE c.delivery_id=p.id AND c.metric=$13
          AND c.source=p.platform AND c.value IS NOT NULL AND c.observed_at<p.until)
        ORDER BY observed_at DESC LIMIT 1) latest ON true
      LEFT JOIN LATERAL (SELECT b.observed_at,b.detail FROM desk_observations b WHERE b.delivery_id=p.id AND b.metric=$13
        AND b.source=p.platform AND b.observed_at<p.until ORDER BY b.observed_at DESC LIMIT 1) attempt ON true
      LEFT JOIN LATERAL (
        SELECT sum(b.value-coalesce(a.value,c.value))::float8 AS change,count(b.value)::int AS reads,
          count(*)::int AS attempts,bool_or(b.milestone_hours IS NOT NULL) AS milestones,
          CASE WHEN count(b.value)>=2 THEN
            ((array_agg(b.value ORDER BY b.observed_at DESC) FILTER(WHERE b.value IS NOT NULL))[1] -
             (array_agg(b.value ORDER BY b.observed_at) FILTER(WHERE b.value IS NOT NULL))[1])::float8 END AS measured,
          count(b.value-coalesce(a.value,c.value))::int AS comparisons
        FROM (
          SELECT delivery_id,metric,source,boundary,observed_at,value,milestone_hours FROM desk_observations
          UNION ALL SELECT k.delivery_id,k.metric,k.source,k.boundary,k.observed_at,k.value,NULL FROM desk_observation_baseline k
          WHERE $17 AND NOT EXISTS(SELECT 1 FROM desk_observations o WHERE o.delivery_id=k.delivery_id
            AND o.metric=k.metric AND o.source=k.source AND o.boundary=k.boundary)
        ) b LEFT JOIN desk_observations a ON a.delivery_id=b.delivery_id AND a.source=b.source
          AND a.metric=b.metric AND a.boundary=(((b.boundary AT TIME ZONE p.timezone)::date-1)::timestamp AT TIME ZONE p.timezone)
        LEFT JOIN desk_observation_baseline c ON c.delivery_id=b.delivery_id AND c.source=b.source
          AND c.metric=b.metric AND c.boundary=(((b.boundary AT TIME ZONE p.timezone)::date-1)::timestamp AT TIME ZONE p.timezone)
        WHERE b.delivery_id=p.id AND b.source=p.platform AND b.metric=$13 AND b.observed_at>=p.since AND b.observed_at<p.until
      ) deltas ON true
    ) SELECT *,count(*) OVER()::int AS matches FROM scored WHERE ($14::float8 IS NULL OR
      (CASE WHEN $15='total' THEN total ELSE change END)>=$14)
    ORDER BY (CASE WHEN $15='total' THEN total ELSE change END) DESC NULLS LAST,"publishedAt" DESC,id LIMIT 50 OFFSET $16`,
      [team,provider,from,to,owner,platform,target,media,String(q.artifactId||''),String(q.postId||''),publishedFrom,publishedTo,
       field,minimum,q.mode==='total'?'total':'change',page*50,q.readings==='period'])
    return {items:rows,page}
  })
  app.get(base+'/posts/:id',async req => {
    const team=req.actor.teamId
    const from=date(req.query.from),to=date(req.query.to)
    if (from && to && from>to) throw failure(400,'请选择有效的起止日期')
    const deliveryId=req.params.id
    if (req.query.readings==='all') {
      const {rows:[post]}=await pool.query(`SELECT p.id,p.title,p.platform,p.label,p.owner_id AS "ownerId",
        p.artifact_id AS "artifactId",p.artifact_version AS version,p.actual_at AS "publishedAt",d.body,
        t.timezone AS zone,s.status,s.next_at AS "nextAt",s.retry_at AS "retryAt",s.last_error AS "lastError",
        s.milestone_hours AS "milestoneHours",s.focus,s.evergreen,coalesce(m.active,true) AS monitored,
        coalesce((SELECT jsonb_agg(jsonb_build_object('id',f.id,'type',f.mime,'name',f.name) ORDER BY a.ord)
          FROM jsonb_array_elements(d.attachments) WITH ORDINALITY a(file,ord)
          JOIN desk_files f ON f.team_id=p.team_id AND f.id=coalesce(a.file->>'id',a.file#>>'{}') AND f.state='ready'),'[]') AS files
        FROM desk_dashboard_posts p JOIN desk_deliveries d ON d.id=p.id JOIN teams t ON t.id=p.team_id
        LEFT JOIN desk_monitor_schedule s ON s.delivery_id=p.id LEFT JOIN desk_post_monitor m ON m.delivery_id=p.id
        WHERE p.team_id=$1 AND p.id=$2 AND NOT coalesce(m.redacted,false)`,[team,deliveryId])
      if (!post) throw failure(404,'找不到这条可查看的成功投递')
      const all=await observationSeries(pool,team,post.zone,{deliveryId,from,to})
      const items=all.filter(r=>(!from||r.day>=from)&&(!to||r.day<=to))
      const {rows:history}=await pool.query(`SELECT day::text,metric,value::float8,source,fetched_at AS "fetchedAt"
        FROM desk_history_days WHERE delivery_id=$1 AND timezone=$2 AND ($3::date IS NULL OR day>=$3)
        AND ($4::date IS NULL OR day<=$4) ORDER BY day,metric`,[deliveryId,post.zone,from,to])
      return {post,items,history}
    }
    options(req)
    const {rows:[clock]}=await pool.query('SELECT timezone FROM teams WHERE id=$1',[team])
    const series=await observationSeries(pool,team,clock.timezone,{deliveryId,from,to})
    const items=series.filter(r=>r.day>=from && r.day<=to && r.source===r.platform && fields[r.platform].includes(r.metric))
      .reverse().map(r=>({...r,change:r.milestoneHours!=null || r.previousDay===r.adjacentDay ? r.intervalChange : null}))
    return {items}
  })
}
