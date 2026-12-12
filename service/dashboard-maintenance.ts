import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { gzipSync, gunzipSync } from 'node:zlib'
import { PutObjectCommand, GetObjectCommand, DeleteObjectCommand } from '@aws-sdk/client-s3'
import { transaction } from './jobs.ts'
import { objectClient } from './object-store.ts'

const columns = '(team_id,unit,day,owner_id,platform,target,media,metric,value,change,known,expected,changed_count,observed_at)'
const start = '($2::date::timestamp AT TIME ZONE $3)'
const end = '(($2::date+1)::timestamp AT TIME ZONE $3)'
const previous = '(($2::date-1)::timestamp AT TIME ZONE $3)'

async function rebuildPeriod(db, team, day, unit) {
  const source = unit === 'month' ? 'day' : 'month'
  await db.query(`DELETE FROM desk_dashboard_period WHERE team_id=$1 AND unit=$3 AND day=date_trunc($3,$2::date)::date`, [team,day,unit])
  await db.query(`INSERT INTO desk_dashboard_period ${columns}
    SELECT team_id,$3,date_trunc($3,$2::date)::date,owner_id,platform,target,media,metric,
    CASE WHEN position('.' in metric)>0 THEN (array_agg(value ORDER BY day DESC))[1] ELSE sum(value) END,
    sum(change), (array_agg(known ORDER BY day DESC))[1], (array_agg(expected ORDER BY day DESC))[1],
    sum(changed_count), max(observed_at)
    FROM desk_dashboard_period WHERE team_id=$1 AND unit=$4
    AND day>=date_trunc($3,$2::date)::date AND day<(date_trunc($3,$2::date) + ('1 '||$3)::interval)::date
    GROUP BY team_id,owner_id,platform,target,media,metric`,[team,day,unit,source])
}

async function recoverDay(db,team,day,zone) {
  // This path is only needed if an older, already archived day receives a correction.
  await db.query(`CREATE TEMP TABLE desk_daily_recovered ON COMMIT DROP AS SELECT delivery_id,metric,source,boundary,value,observed_at,milestone_hours
    FROM desk_observations WHERE false`)
  await db.query('CREATE UNIQUE INDEX ON desk_daily_recovered(delivery_id,metric,source,boundary)')
  const {rows:[span]}=await db.query(`SELECT (($1::date-1)::timestamp AT TIME ZONE $2) AS start,
    (($1::date+1)::timestamp AT TIME ZONE $2) AS finish`,[day,zone])
  const archives=(await db.query(`SELECT object_key,checksum FROM desk_observation_archives WHERE team_id=$1
    AND month BETWEEN date_trunc('month',$2::date-1)::date AND date_trunc('month',$2::date)::date ORDER BY stored_at,object_key`,[team,day])).rows
  for(const a of archives){
    const bytes=await archivedBytes(a.object_key)
    if(digest(bytes)!==a.checksum)throw new Error('归档校验失败，已保留原有汇总')
    const points=JSON.parse(gunzipSync(bytes).toString()).filter(r=>+new Date(r.observed_at)>=+new Date(span.start)&&+new Date(r.observed_at)<+new Date(span.finish))
    if(points.length) await db.query(`INSERT INTO desk_daily_recovered SELECT delivery_id,metric,source,boundary,value,observed_at,milestone_hours FROM
      jsonb_to_recordset($1::jsonb) p(delivery_id text,metric text,source text,boundary timestamptz,value bigint,observed_at timestamptz,milestone_hours integer)
      ON CONFLICT(delivery_id,metric,source,boundary) DO UPDATE SET value=excluded.value,observed_at=excluded.observed_at`,[JSON.stringify(points)])
  }
  await db.query(`INSERT INTO desk_daily_recovered SELECT o.delivery_id,o.metric,o.source,o.boundary,o.value,o.observed_at,o.milestone_hours
    FROM desk_observations o JOIN desk_deliveries d ON d.id=o.delivery_id WHERE d.team_id=$1 AND o.source IN ('x','telegram')
    AND o.observed_at >= $2 AND o.observed_at < $3 ON CONFLICT(delivery_id,metric,source,boundary)
    DO UPDATE SET value=excluded.value,observed_at=excluded.observed_at`,[team,span.start,span.finish])
}
async function processDay(db) {
  const { rows: [r] } = await db.query(`SELECT q.team_id AS team,q.day::text,t.timezone AS zone,
    q.day < (now() AT TIME ZONE t.timezone)::date-interval '5 years' AS expired
    FROM desk_dashboard_dirty q JOIN teams t ON t.id=q.team_id WHERE q.day <= (now() AT TIME ZONE t.timezone)::date
    ORDER BY (q.day=(now() AT TIME ZONE t.timezone)::date) DESC,q.updated_at,q.day FOR UPDATE OF q,t SKIP LOCKED LIMIT 1`)
  if (!r) return false
  const args = [r.team,r.day,r.zone]
  await db.query('DELETE FROM desk_dashboard_dirty WHERE team_id=$1 AND day=$2',args.slice(0,2))
  if(r.expired)return true
  await db.query(`DELETE FROM desk_dashboard_period WHERE team_id=$1 AND day=$2 AND unit='day' AND position('.' in metric)=0`,args.slice(0,2))
  await db.query(`INSERT INTO desk_dashboard_period ${columns}
    SELECT team_id,'day',$2,owner_id,'','','',metric,count(*),count(*),count(*),count(*),count(*),max(happened_at)
    FROM desk_activity WHERE team_id=$1 AND happened_at>=${start} AND happened_at<${end}
    GROUP BY team_id,owner_id,metric`,args)
  await db.query(`INSERT INTO desk_dashboard_period ${columns}
    SELECT team_id,'day',$2,owner_id,platform,target,media,'published',count(*),count(*),count(*),count(*),count(*),max(actual_at)
    FROM desk_dashboard_posts WHERE team_id=$1 AND actual_at>=${start} AND actual_at<${end}
    GROUP BY team_id,owner_id,platform,target,media`,args)
  const {rows:[cold]} = await db.query(`SELECT EXISTS(SELECT 1 FROM desk_observation_archives
    WHERE team_id=$1 AND month BETWEEN date_trunc('month',$2::date-1)::date AND date_trunc('month',$2::date)::date) AS archived`,args.slice(0,2))
  if (cold.archived) await recoverDay(db,r.team,r.day,r.zone)
  const readings=cold.archived?'desk_daily_recovered':'desk_observations'
  {
    await db.query(`DELETE FROM desk_dashboard_period WHERE team_id=$1 AND day=$2 AND unit='day' AND position('.' in metric)>0`,args.slice(0,2))
    await db.query(`WITH day_points AS (
      SELECT delivery_id,metric,source,bool_or(milestone_hours IS NOT NULL) AS milestone,
        (array_agg(value ORDER BY observed_at DESC) FILTER(WHERE value IS NOT NULL))[1] AS value,
        (array_agg(value ORDER BY observed_at) FILTER(WHERE value IS NOT NULL))[1] AS first,
        count(value) AS reads,max(observed_at) AS observed_at
      FROM ${readings} WHERE observed_at>=${start} AND observed_at<${end}
      GROUP BY delivery_id,metric,source
    )
    INSERT INTO desk_dashboard_period ${columns}
      SELECT p.team_id,'day',$2,p.owner_id,p.platform,p.target,p.media,p.platform||'.'||f.field,
      sum(b.value), sum(x.delta),count(b.value),count(*),count(x.delta),max(b.observed_at)
      FROM desk_dashboard_posts p JOIN desk_dashboard_fields f ON f.platform=p.platform
      LEFT JOIN day_points b ON b.delivery_id=p.id AND b.metric=f.field AND b.source=p.platform
      LEFT JOIN ${readings} a ON a.delivery_id=p.id AND a.metric=f.field AND a.source=p.platform AND a.boundary=${previous} AND a.milestone_hours IS NULL
      LEFT JOIN desk_observation_baseline c ON c.delivery_id=p.id AND c.metric=f.field AND c.source=p.platform AND c.boundary=${previous}
      CROSS JOIN LATERAL (SELECT CASE WHEN b.milestone THEN CASE WHEN b.reads>=2 THEN b.value-b.first END
        ELSE b.value-coalesce(a.value,c.value) END AS delta) x
      WHERE p.team_id=$1 AND (coalesce(p.confirmed_at,p.actual_at)<=${start}+interval '5 minutes' OR b.delivery_id IS NOT NULL) AND NOT EXISTS(SELECT 1 FROM desk_post_monitor m
        WHERE m.delivery_id=p.id AND m.redacted AND NOT m.cleanup_pending) GROUP BY p.team_id,p.owner_id,p.platform,p.target,p.media,f.field`,args)
  }
  await rebuildPeriod(db,r.team,r.day,'month')
  await rebuildPeriod(db,r.team,r.day,'year')
  return true
}

const digest = (bytes) => createHash('sha256').update(bytes).digest('hex')
async function persistArchive(key, bytes, checksum) {
  let copy
  if (process.env.TEAM_LOCAL_FILES) {
    const file = join(process.env.TEAM_LOCAL_FILES,key)
    await mkdir(dirname(file),{recursive:true})
    await writeFile(file,bytes)
    copy = await readFile(file)
  } else {
    const bucket = process.env.S3_BUCKET
    if (!bucket) throw new Error('缺少归档存储，已保留在线读数')
    const s3 = objectClient()
    try {
      await s3.send(new PutObjectCommand({ Bucket:bucket,Key:key,Body:bytes,ContentType:'application/gzip' }))
      const result = await s3.send(new GetObjectCommand({ Bucket:bucket,Key:key }))
      copy = await result.Body!.transformToByteArray()
    } finally { s3.destroy() }
  }
  if (digest(copy)!==checksum) throw new Error('归档校验失败，已保留在线读数')
}

// One private content-addressed object per post/month. Retried transactions write identical bytes.
export async function archiveObservations(pool) {
  return transaction(pool,async db => {
    const {rows:[part]} = await db.query(`SELECT d.team_id AS team,o.delivery_id AS post,t.timezone AS zone,
      date_trunc('month',o.observed_at AT TIME ZONE t.timezone)::date::text AS month
      FROM desk_observations o JOIN desk_deliveries d ON d.id=o.delivery_id JOIN teams t ON t.id=d.team_id
      WHERE o.source IN ('x','telegram') AND o.observed_at < ((date_trunc('month',now() AT TIME ZONE t.timezone)-interval '24 months') AT TIME ZONE t.timezone)
      AND NOT EXISTS(SELECT 1 FROM desk_dashboard_dirty q WHERE q.team_id=d.team_id
        AND q.day BETWEEN date_trunc('month',o.observed_at AT TIME ZONE t.timezone)::date
        AND (date_trunc('month',o.observed_at AT TIME ZONE t.timezone)+interval '1 month')::date)
      ORDER BY o.boundary FOR UPDATE OF o SKIP LOCKED LIMIT 1`)
    if (!part) return false
    const args=[part.post,part.month,part.zone]
    const where = `delivery_id=$1 AND source IN ('x','telegram') AND observed_at>=($2::date::timestamp AT TIME ZONE $3)
      AND observed_at<(($2::date+interval '1 month') AT TIME ZONE $3)`
    const {rows} = await db.query(`SELECT * FROM desk_observations WHERE ${where} ORDER BY boundary,metric,source FOR UPDATE`,args)
    if (!rows.length) return false
    const existing=(await db.query(`SELECT object_key,checksum FROM desk_observation_archives WHERE delivery_id=$1 AND month=$2 ORDER BY stored_at,object_key FOR UPDATE`,args.slice(0,2))).rows
    const merged=new Map()
    const add=r=>merged.set([r.metric,r.source,new Date(r.boundary).toISOString()].join('|'),r)
    for(const a of existing){
      const previous=await archivedBytes(a.object_key)
      if(digest(previous)!==a.checksum)throw new Error('归档校验失败，保留新旧读数待重试')
      JSON.parse(gunzipSync(previous).toString()).forEach(add)
    }
    rows.forEach(add)
    const bytes=gzipSync(Buffer.from(JSON.stringify([...merged.values()]))), checksum=digest(bytes)
    const key='observation-archives/'+part.month+'/'+checksum+'.json.gz'
    // A correction can restore the exact bytes of an earlier archive version.
    await db.query('DELETE FROM desk_archive_gc WHERE object_key=$1',[key])
    await persistArchive(key,bytes,checksum)
    await db.query(`INSERT INTO desk_observation_archives(team_id,month,delivery_id,object_key,checksum,row_count)
      VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`,[part.team,part.month,part.post,key,checksum,merged.size])
    for(const a of existing.filter(a=>a.object_key!==key)){
      await db.query('INSERT INTO desk_archive_gc VALUES($1) ON CONFLICT DO NOTHING',[a.object_key])
      await db.query('DELETE FROM desk_observation_archives WHERE object_key=$1',[a.object_key])
    }
    await db.query(`INSERT INTO desk_observation_baseline(delivery_id,metric,source,boundary,value,observed_at)
      SELECT DISTINCT ON (metric,source) delivery_id,metric,source,boundary,value,observed_at FROM desk_observations
      WHERE ${where} AND value IS NOT NULL ORDER BY metric,source,observed_at DESC ON CONFLICT(delivery_id,metric,source)
      DO UPDATE SET boundary=excluded.boundary,value=excluded.value,observed_at=excluded.observed_at
      WHERE excluded.observed_at>=desk_observation_baseline.observed_at`,args)
    await db.query('DELETE FROM desk_observations WHERE '+where,args)
    return true
  })
}

async function archivedBytes(key) {
  if (process.env.TEAM_LOCAL_FILES) return readFile(join(process.env.TEAM_LOCAL_FILES,key))
  if (!process.env.S3_BUCKET) throw new Error('请配置私有归档存储')
  const s3=objectClient()
  try {
    const result=await s3.send(new GetObjectCommand({Bucket:process.env.S3_BUCKET,Key:key}))
    return Buffer.from(await result.Body!.transformToByteArray())
  } finally {s3.destroy()}
}
async function reclaimObject(pool) {
  return transaction(pool,async db=>{
    const {rows:[r]}=await db.query('SELECT object_key FROM desk_archive_gc ORDER BY object_key LIMIT 1 FOR UPDATE SKIP LOCKED')
    if(!r)return
    if(process.env.TEAM_LOCAL_FILES) await rm(join(process.env.TEAM_LOCAL_FILES,r.object_key),{force:true})
    else {
      if (!process.env.S3_BUCKET) throw new Error('请配置私有归档存储')
      const s3=objectClient()
      try {await s3.send(new DeleteObjectCommand({Bucket:process.env.S3_BUCKET,Key:r.object_key}))}
      finally {s3.destroy()}
    }
    await db.query('DELETE FROM desk_archive_gc WHERE object_key=$1',[r.object_key])
    return true
  })
}

// Remove this post's contribution without discarding a colleague's figures in the same aggregate.
async function cleanRedactedPost(pool) {
  return transaction(pool,async db=>{
    const {rows:[p]}=await db.query(`SELECT p.*,t.timezone,(p.actual_at AT TIME ZONE t.timezone)::date::text AS published
      FROM desk_post_monitor m JOIN desk_dashboard_posts p ON p.id=m.delivery_id JOIN teams t ON t.id=p.team_id
      WHERE m.cleanup_pending ORDER BY p.id LIMIT 1 FOR UPDATE OF m SKIP LOCKED`)
    if(!p)return
    await db.query('SELECT id FROM teams WHERE id=$1 FOR UPDATE',[p.team_id])
    const archives=(await db.query('SELECT * FROM desk_observation_archives WHERE delivery_id=$1 ORDER BY month FOR UPDATE',[p.id])).rows
    const online=(await db.query('SELECT * FROM desk_observations WHERE delivery_id=$1 AND source=$2 FOR UPDATE',[p.id,p.platform])).rows
    const readings=new Map()
    const record=r=>readings.set(r.metric+'|'+new Date(r.boundary).toISOString(),r)
    for(const a of archives) {
      const bytes=await archivedBytes(a.object_key)
      if(digest(bytes)!==a.checksum)throw new Error('待清理归档的校验和不符')
      JSON.parse(gunzipSync(bytes).toString('utf8')).forEach(record)
    }
    online.forEach(record)
    const formatter=new Intl.DateTimeFormat('sv-SE',{timeZone:p.timezone,year:'numeric',month:'2-digit',day:'2-digit'})
    const byField=new Map()
    for(const r of [...readings.values()].sort((a,b)=>+new Date(a.observed_at)-+new Date(b.observed_at))) {
      if(!byField.has(r.metric))byField.set(r.metric,new Map())
      const dates=byField.get(r.metric), day=formatter.format(new Date(r.observed_at))
      const entry=dates.get(day) || {values:[],milestone:false}
      if(r.value!=null)entry.values.push(Number(r.value))
      if(r.milestone_hours!=null)entry.milestone=true
      dates.set(day,entry)
    }
    const points=[]
    for(const [field,dates] of byField) for(const [date,entry] of dates){
      const prevDate=new Date(Date.parse(date)-86400000).toISOString().slice(0,10)
      const value=entry.values.at(-1)??null
      const prev=entry.milestone?(entry.values.length>=2?entry.values[0]:null):dates.get(prevDate)?.values.at(-1)
      points.push({day:date,metric:p.platform+'.'+field,value,delta:value!=null&&prev!=null?value-prev:null})
    }
    const dims=[p.team_id,p.owner_id,p.platform,p.target,p.media,p.published]
    const filter="team_id=$1 AND owner_id=$2 AND platform=$3 AND target=$4 AND media=$5 AND day>=$6 AND unit='day' AND position('.' in metric)>0"
    const {rows:months}=await db.query(`SELECT DISTINCT date_trunc('month',day)::date::text AS month FROM desk_dashboard_period WHERE ${filter}`,dims)
    await db.query(`WITH affected AS (
       SELECT d.day,d.metric,x.value,x.delta FROM (SELECT day,metric FROM desk_dashboard_period WHERE ${filter}) d
       LEFT JOIN jsonb_to_recordset($7::jsonb) x(day date,metric text,value bigint,delta bigint) USING(day,metric)
       WHERE $8::timestamptz <= (d.day::timestamp AT TIME ZONE $9) + interval '5 minutes' OR x.day IS NOT NULL
     ) UPDATE desk_dashboard_period s SET
       value=CASE WHEN s.known>(a.value IS NOT NULL)::int THEN s.value-coalesce(a.value,0) END,
       change=CASE WHEN s.changed_count>(a.delta IS NOT NULL)::int THEN s.change-coalesce(a.delta,0) END,
       expected=greatest(0,s.expected-1), known=greatest(0,s.known-(a.value IS NOT NULL)::int),
       changed_count=greatest(0,s.changed_count-(a.delta IS NOT NULL)::int)
       FROM affected a WHERE s.team_id=$1 AND s.owner_id=$2 AND s.platform=$3 AND s.target=$4
       AND s.media=$5 AND s.unit='day' AND s.day=a.day AND s.metric=a.metric`,
       [...dims,JSON.stringify(points),p.confirmed_at || p.actual_at,p.timezone])
    await db.query(`DELETE FROM desk_dashboard_period WHERE ${filter} AND expected=0`,dims)
    const years=new Set()
    for(const {month} of months){await rebuildPeriod(db,p.team_id,month,'month');years.add(month.slice(0,4)+'-01-01')}
    for(const year of years)await rebuildPeriod(db,p.team_id,year,'year')
    // Commit a durable deletion queue, so an interrupted object deletion can safely be retried.
    await db.query('INSERT INTO desk_archive_gc SELECT object_key FROM desk_observation_archives WHERE delivery_id=$1 ON CONFLICT DO NOTHING',[p.id])
    await db.query('DELETE FROM desk_observation_archives WHERE delivery_id=$1',[p.id])
    await db.query('DELETE FROM desk_observation_baseline WHERE delivery_id=$1',[p.id])
    await db.query('DELETE FROM desk_observations WHERE delivery_id=$1 AND source=$2',[p.id,p.platform])
    await db.query('DELETE FROM desk_history_days WHERE delivery_id=$1',[p.id])
    await db.query('UPDATE desk_post_monitor SET cleanup_pending=false WHERE delivery_id=$1',[p.id])
  })
}

const lastMaintenance = new WeakMap()
export async function refreshDashboard(pool) {
  const last = lastMaintenance.get(pool) || 0
  if (Date.now()-last>=3600000) {
    // Seed each team-day even after total collector failure, so a previous day never looks like a new reading.
    await pool.query(`INSERT INTO desk_dashboard_dirty(team_id,day)
      SELECT id,(now() AT TIME ZONE t.timezone)::date FROM teams t WHERE NOT EXISTS
      (SELECT 1 FROM desk_dashboard_period p WHERE p.team_id=t.id AND p.unit='day'
       AND p.day=(now() AT TIME ZONE t.timezone)::date) ON CONFLICT DO NOTHING`)
    await pool.query(`DELETE FROM desk_dashboard_period p USING teams t WHERE t.id=p.team_id
      AND p.day < date_trunc(p.unit,(now() AT TIME ZONE t.timezone)::date-interval '5 years')::date`)
    lastMaintenance.set(pool,Date.now())
  }
  for (let n=0;n<64;n++) if (!await transaction(pool,processDay)) break
  await cleanRedactedPost(pool)
  for (let n=0;n<8;n++) if (!await reclaimObject(pool)) break
  // Drain old observations in bounded batches. Archive failures never block publication or daily rollups.
  for (let n=0;n<8;n++) if (!await archiveObservations(pool)) break
}
