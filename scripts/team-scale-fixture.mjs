import assert from 'node:assert/strict'
import { refreshDashboard } from '../service/dashboard-maintenance.ts'

// Called only on the disposable cluster created by test-team-postgres.mjs.
export async function checkTwoDaysAtScale(pool,app) {
  const start=performance.now()
  await pool.query("INSERT INTO team_members(team_id,user_id,role) SELECT 'A','scale-'||n,'member' FROM generate_series(0,19) n")
  await pool.query(`INSERT INTO desk_connections(id,team_id,owner_id,platform,label,target_id,secret)
    SELECT 'scale-c-'||n||p,'A','scale-'||n,p,'sample','target-'||n||p,'test-unused'
    FROM generate_series(0,19) n CROSS JOIN (VALUES ('x'),('telegram')) t(p)`)
  await pool.query(`INSERT INTO desk_deliveries(id,team_id,owner_id,artifact_id,artifact_version,connection_id,body,request_id,
    scheduled_at,status,actual_at,confirmed_at) SELECT 'scale-post-'||n,'A','scale-'||(n%20),'a'||n,1,
    'scale-c-'||(n%20)||CASE WHEN (n/20)%2=0 THEN 'x' ELSE 'telegram' END,'test','req'||n,at,'sent',at,at
    FROM generate_series(0,14999) n CROSS JOIN LATERAL
    (SELECT (((now() AT TIME ZONE 'Asia/Shanghai')::date-2-(n/20))::timestamp AT TIME ZONE 'Asia/Shanghai') AS at) t`)
  // Start with an existing post inventory and time one two-day sampling window.
  await pool.query("DELETE FROM desk_dashboard_dirty WHERE team_id='A'")
  const stats=await pool.query(`INSERT INTO desk_observations(delivery_id,metric,source,boundary,value,observed_at)
    SELECT d.id,f.field,c.platform,at,100+step,at+interval '5 minutes'
    FROM desk_deliveries d JOIN desk_connections c ON c.id=d.connection_id
    JOIN desk_dashboard_fields f ON f.platform=c.platform CROSS JOIN generate_series(0,1) step
    CROSS JOIN LATERAL (SELECT (((now() AT TIME ZONE 'Asia/Shanghai')::date-1+step)::timestamp AT TIME ZONE 'Asia/Shanghai') AS at) t
    WHERE d.id LIKE 'scale-post-%'`)
  assert.equal(stats.rowCount,120000)
  await pool.query('ANALYZE desk_observations; ANALYZE desk_deliveries; ANALYZE desk_connections')
  const seedMs=Math.round(performance.now()-start), roll=performance.now()
  await refreshDashboard(pool)
  const rollupMs=Math.round(performance.now()-roll)
  const day=(await pool.query("SELECT (now() AT TIME ZONE 'Asia/Shanghai')::date::text AS day")).rows[0].day
  const endpoint='/v1/teams/A/dashboard?from='+day+'&to='+day
  const timings=[]
  const get=async (id,personal) => {
    const then=performance.now()
    const res=await app.inject({url:endpoint+(personal?'&owner=me':''),headers:{authorization:'Bearer scale-'+id}})
    assert.equal(res.statusCode,200,res.body)
    const data=res.json().items.filter(r=>r.metric.includes('.'))
    assert.equal(data.length,8)
    for (const row of data) {
      const count=personal?375:7500
      assert.equal(row.known,count); assert.equal(row.change,count); assert.equal(row.value,101*count)
    }
    timings.push(performance.now()-then)
  }
  for(const personal of [false,true]) await Promise.all(Array.from({length:20},(_,i)=>get(i,personal)))
  timings.sort((a,b)=>a-b)
  return {members:20,posts:15000,observations:stats.rowCount,seedMs,rollupMs,reads:timings.length,p95ms:Math.round(timings[Math.ceil(timings.length*.95)-1])}
}
