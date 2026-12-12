import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import Fastify from 'fastify'
import { registerDashboard, needsCapacityReview } from '../service/dashboard.ts'

// The fixture uses the real capacity endpoint and rolls back the entire synthetic team.
export async function checkCapacityThreshold(pool) {
  const team='capacity-'+randomUUID(), tx=await pool.connect(), app=Fastify()
  const start=performance.now()
  try {
    await tx.query('BEGIN')
    await tx.query('INSERT INTO teams(id,name) VALUES($1,$1)', [team])
    await tx.query("INSERT INTO desk_connections(id,team_id,owner_id,platform,label,target_id,secret) VALUES($1,$1,'admin','x','测试账号','123','fixture')",[team])
    app.addHook('preHandler',async req=>{req.actor={id:'admin',teamId:team,role:'admin'}})
    registerDashboard(app,tx)
    const insert=(first,last)=>tx.query(`INSERT INTO desk_deliveries(id,team_id,owner_id,artifact_id,artifact_version,connection_id,body,request_id,scheduled_at,status,actual_at)
      SELECT $1||'-'||n,$1,'admin','test-'||n,1,$1,'容量测试',n::text,now(),'sent',now() FROM generate_series($2::int,$3::int) n`,[team,first,last])
    const capacity=async()=>{
      const r=await app.inject({method:'GET',url:'/v1/teams/'+team+'/dashboard/capacity'})
      assert.equal(r.statusCode,200,r.body)
      return r.json()
    }
    await insert(1,14999)
    const before=await capacity()
    assert.equal(before.monitored,14999)
    assert.equal(before.review,before.volumeRatio!=null&&before.volumeRatio>=0.7)
    await insert(15000,15000)
    const at=await capacity()
    assert.equal(at.monitored,15000)
    assert.equal(at.review,true)
    assert.equal(needsCapacityReview(14999,0.6999),false)
    assert.equal(needsCapacityReview(14999,0.70),true)
    return {before:before.monitored,at:at.monitored,elapsedMs:Math.round(performance.now()-start)}
  } finally {
    try {await tx.query('ROLLBACK')} finally {tx.release();await app.close()}
  }
}
